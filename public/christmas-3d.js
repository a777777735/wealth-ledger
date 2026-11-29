/**
 * 3D 靜謐聖誕夜 (Silent Christmas Night 3D)
 * 100% 純程式即時運算（純 WebGL + GLSL 著色器 + Web Audio 合成八音盒）
 * 無任何外部圖檔、無貼圖檔、無音檔、無第三方 3D 函式庫依賴。
 */
(function () {
  'use strict';

  // ==========================
  // 1. Minimal 3D Math Library
  // ==========================
  const M4 = {
    identity() {
      return new Float32Array([
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ]);
    },
    perspective(fovRad, aspect, near, far) {
      const f = 1.0 / Math.tan(fovRad / 2);
      const nf = 1 / (near - far);
      const out = new Float32Array(16);
      out[0] = f / aspect;
      out[5] = f;
      out[10] = (far + near) * nf;
      out[11] = -1;
      out[14] = 2 * far * near * nf;
      return out;
    },
    lookAt(eye, target, up) {
      let zx = eye[0] - target[0];
      let zy = eye[1] - target[1];
      let zz = eye[2] - target[2];
      let len = Math.hypot(zx, zy, zz) || 1;
      zx /= len; zy /= len; zz /= len;

      let xx = up[1] * zz - up[2] * zy;
      let xy = up[2] * zx - up[0] * zz;
      let xz = up[0] * zy - up[1] * zx;
      len = Math.hypot(xx, xy, xz) || 1;
      xx /= len; xy /= len; xz /= len;

      const yx = zy * xz - zz * xy;
      const yy = zz * xx - zx * xz;
      const yz = zx * xy - zy * xx;

      return new Float32Array([
        xx, yx, zx, 0,
        xy, yy, zy, 0,
        xz, yz, zz, 0,
        -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
        -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
        -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
        1,
      ]);
    },
    multiply(a, b) {
      const out = new Float32Array(16);
      for (let i = 0; i < 4; i++) {
        const ai0 = a[i], ai1 = a[i + 4], ai2 = a[i + 8], ai3 = a[i + 12];
        out[i]      = ai0 * b[0]  + ai1 * b[1]  + ai2 * b[2]  + ai3 * b[3];
        out[i + 4]  = ai0 * b[4]  + ai1 * b[5]  + ai2 * b[6]  + ai3 * b[7];
        out[i + 8]  = ai0 * b[8]  + ai1 * b[9]  + ai2 * b[10] + ai3 * b[11];
        out[i + 12] = ai0 * b[12] + ai1 * b[13] + ai2 * b[14] + ai3 * b[15];
      }
      return out;
    },
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  // Deterministic pseudo-random generator so the forest & village layout is artistic and consistent
  function createRng(seed) {
    let s = seed >>> 0;
    return function () {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  // Terrain elevation function (shared by terrain mesh & object placement)
  function getTerrainHeight(x, z) {
    const r = Math.hypot(x, z);
    // Pond depression centered at (2.7, 2.5)
    const pdx = (x - 2.7) / 2.6;
    const pdz = (z - 2.5) / 1.9;
    const pondDist = Math.hypot(pdx, pdz);
    const pondDip = pondDist < 1.25 ? -0.34 * Math.cos(clamp(pondDist / 1.25, 0, 1) * Math.PI * 0.5) : 0;

    // Gentle rolling hills outside central clearing
    const clearingFactor = clamp((r - 5.2) / 9.5, 0, 1);
    const smoothClear = clearingFactor * clearingFactor * (3 - 2 * clearingFactor);

    const hills =
      Math.sin(x * 0.22 + 0.4) * Math.cos(z * 0.21 - 0.3) * 1.35 +
      Math.sin(x * 0.45 - z * 0.35) * 0.42 +
      Math.max(0, (r - 11.0) * 0.22);

    // Subtle snowdrift ripples even in the clearing
    const ripples = Math.sin(x * 0.7 + z * 0.5) * 0.05 + Math.cos(x * 0.4 - z * 0.8) * 0.04;

    // Slight gentle mound under the cabin at (3.4, -2.5)
    const cd = Math.hypot(x - 3.4, z + 2.5);
    const cabinPad = cd < 3.6 ? 0.26 * Math.cos(clamp(cd / 3.6, 0, 1) * Math.PI * 0.5) : 0;

    return hills * smoothClear + ripples * (1 - clamp(1 - pondDist, 0, 1)) + pondDip + cabinPad;
  }

  // ==========================
  // 2. Procedural Mesh Builder
  // ==========================
  // Vertex layout: pos(3), normal(3), color(3), matFlags(2: x=emissive, y=matType [0=default, 1=snow, 2=ice])
  const STRIDE = 11;

  class MeshBuilder {
    constructor() {
      this.verts = [];
      this.indices = [];
      this.vCount = 0;
    }

    addVertex(px, py, pz, nx, ny, nz, r, g, b, emissive = 0, matType = 0) {
      this.verts.push(px, py, pz, nx, ny, nz, r, g, b, emissive, matType);
      return this.vCount++;
    }

    addTri(a, b, c) {
      this.indices.push(a, b, c);
    }

    addQuad(a, b, c, d) {
      this.indices.push(a, b, c, a, c, d);
    }

    // Flat-shaded triangle (computes geometric normal automatically)
    addFlatTri(p0, p1, p2, col, emissive = 0, matType = 0) {
      const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
      const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      const i0 = this.addVertex(p0[0], p0[1], p0[2], nx, ny, nz, col[0], col[1], col[2], emissive, matType);
      const i1 = this.addVertex(p1[0], p1[1], p1[2], nx, ny, nz, col[0], col[1], col[2], emissive, matType);
      const i2 = this.addVertex(p2[0], p2[1], p2[2], nx, ny, nz, col[0], col[1], col[2], emissive, matType);
      this.addTri(i0, i1, i2);
    }

    addFlatQuad(p0, p1, p2, p3, col, emissive = 0, matType = 0) {
      this.addFlatTri(p0, p1, p2, col, emissive, matType);
      this.addFlatTri(p0, p2, p3, col, emissive, matType);
    }

    // Box centered at (cx, cy, cz) with size (sx, sy, sz) and Y rotation rotY
    addBox(cx, cy, cz, sx, sy, sz, col, rotY = 0, emissive = 0, matType = 0) {
      const hx = sx * 0.5, hy = sy * 0.5, hz = sz * 0.5;
      const cos = Math.cos(rotY), sin = Math.sin(rotY);
      const xf = (x, y, z) => [
        cx + x * cos + z * sin,
        cy + y,
        cz - x * sin + z * cos,
      ];
      const p = [
        xf(-hx, -hy,  hz), xf( hx, -hy,  hz), xf( hx,  hy,  hz), xf(-hx,  hy,  hz),
        xf(-hx, -hy, -hz), xf( hx, -hy, -hz), xf( hx,  hy, -hz), xf(-hx,  hy, -hz),
      ];
      this.addFlatQuad(p[0], p[1], p[2], p[3], col, emissive, matType); // +Z
      this.addFlatQuad(p[5], p[4], p[7], p[6], col, emissive, matType); // -Z
      this.addFlatQuad(p[4], p[0], p[3], p[7], col, emissive, matType); // -X
      this.addFlatQuad(p[1], p[5], p[6], p[2], col, emissive, matType); // +X
      this.addFlatQuad(p[3], p[2], p[6], p[7], col, emissive, matType); // +Y
      this.addFlatQuad(p[4], p[5], p[1], p[0], col, emissive, matType); // -Y
    }

    // Cylinder / frustum along Y
    addCylinder(cx, baseY, cz, rBottom, rTop, height, segs, col, emissive = 0, matType = 0) {
      const topY = baseY + height;
      const slope = (rBottom - rTop) / (height || 1);
      for (let i = 0; i < segs; i++) {
        const a0 = (i / segs) * Math.PI * 2;
        const a1 = ((i + 1) / segs) * Math.PI * 2;
        const c0 = Math.cos(a0), s0 = Math.sin(a0);
        const c1 = Math.cos(a1), s1 = Math.sin(a1);

        const n0Len = Math.hypot(c0, slope, s0) || 1;
        const n1Len = Math.hypot(c1, slope, s1) || 1;

        const v0 = this.addVertex(cx + c0 * rBottom, baseY, cz + s0 * rBottom, c0 / n0Len, slope / n0Len, s0 / n0Len, col[0], col[1], col[2], emissive, matType);
        const v1 = this.addVertex(cx + c1 * rBottom, baseY, cz + s1 * rBottom, c1 / n1Len, slope / n1Len, s1 / n1Len, col[0], col[1], col[2], emissive, matType);
        const v2 = this.addVertex(cx + c1 * rTop,    topY,  cz + s1 * rTop,    c1 / n1Len, slope / n1Len, s1 / n1Len, col[0], col[1], col[2], emissive, matType);
        const v3 = this.addVertex(cx + c0 * rTop,    topY,  cz + s0 * rTop,    c0 / n0Len, slope / n0Len, s0 / n0Len, col[0], col[1], col[2], emissive, matType);
        this.addQuad(v0, v1, v2, v3);
      }
      if (rTop > 0.001) {
        const center = this.addVertex(cx, topY, cz, 0, 1, 0, col[0], col[1], col[2], emissive, matType);
        for (let i = 0; i < segs; i++) {
          const a0 = (i / segs) * Math.PI * 2;
          const a1 = ((i + 1) / segs) * Math.PI * 2;
          const p0 = this.addVertex(cx + Math.cos(a0) * rTop, topY, cz + Math.sin(a0) * rTop, 0, 1, 0, col[0], col[1], col[2], emissive, matType);
          const p1 = this.addVertex(cx + Math.cos(a1) * rTop, topY, cz + Math.sin(a1) * rTop, 0, 1, 0, col[0], col[1], col[2], emissive, matType);
          this.addTri(center, p1, p0);
        }
      }
    }

    // Scalloped pine tier with optional snow-dusted outer tips
    addPineTier(cx, baseY, cz, radius, height, lobes, pineCol, snowCol, rotOffset = 0) {
      const segs = lobes * 2;
      const tipY = baseY + height;
      const apex = [cx, tipY, cz];

      for (let i = 0; i < segs; i++) {
        const a0 = rotOffset + (i / segs) * Math.PI * 2;
        const a1 = rotOffset + ((i + 1) / segs) * Math.PI * 2;
        const r0 = radius * (i % 2 === 0 ? 1.06 : 0.78);
        const r1 = radius * ((i + 1) % 2 === 0 ? 1.06 : 0.78);
        const droop0 = i % 2 === 0 ? -height * 0.08 : height * 0.02;
        const droop1 = (i + 1) % 2 === 0 ? -height * 0.08 : height * 0.02;

        const p0 = [cx + Math.cos(a0) * r0, baseY + droop0, cz + Math.sin(a0) * r0];
        const p1 = [cx + Math.cos(a1) * r1, baseY + droop1, cz + Math.sin(a1) * r1];
        // Mid-ring for snow cap gradient
        const m0 = [lerp(apex[0], p0[0], 0.58), lerp(apex[1], p0[1], 0.58) + 0.02, lerp(apex[2], p0[2], 0.58)];
        const m1 = [lerp(apex[0], p1[0], 0.58), lerp(apex[1], p1[1], 0.58) + 0.02, lerp(apex[2], p1[2], 0.58)];

        // Upper snow-dusted pine slopes
        this.addFlatTri(apex, m1, m0, snowCol, 0, 1);
        // Lower deep evergreen boughs
        this.addFlatQuad(m0, m1, p1, p0, pineCol, 0, 0);
      }
    }

    // UV sphere (for snowman, ornaments, lantern glow)
    addSphere(cx, cy, cz, radius, latSegs, lonSegs, col, emissive = 0, matType = 0) {
      const startIdx = this.vCount;
      for (let y = 0; y <= latSegs; y++) {
        const v = y / latSegs;
        const phi = v * Math.PI;
        const sinP = Math.sin(phi), cosP = Math.cos(phi);
        for (let x = 0; x <= lonSegs; x++) {
          const u = x / lonSegs;
          const theta = u * Math.PI * 2;
          const nx = Math.cos(theta) * sinP;
          const ny = cosP;
          const nz = Math.sin(theta) * sinP;
          this.addVertex(
            cx + nx * radius, cy + ny * radius, cz + nz * radius,
            nx, ny, nz, col[0], col[1], col[2], emissive, matType
          );
        }
      }
      const stride = lonSegs + 1;
      for (let y = 0; y < latSegs; y++) {
        for (let x = 0; x < lonSegs; x++) {
          const a = startIdx + y * stride + x;
          const b = a + stride;
          this.addTri(a, b, a + 1);
          this.addTri(a + 1, b, b + 1);
        }
      }
    }

    // 3D 5-pointed star topper
    addStar3D(cx, cy, cz, outerR, innerR, depth, col, emissive = 1.0) {
      const front = [cx, cy, cz + depth];
      const back = [cx, cy, cz - depth];
      const pts = [];
      for (let i = 0; i < 10; i++) {
        const a = Math.PI * 0.5 + (i / 10) * Math.PI * 2;
        const r = i % 2 === 0 ? outerR : innerR;
        pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r, cz]);
      }
      for (let i = 0; i < 10; i++) {
        const p0 = pts[i];
        const p1 = pts[(i + 1) % 10];
        this.addFlatTri(front, p0, p1, col, emissive, 0);
        this.addFlatTri(back, p1, p0, col, emissive, 0);
      }
    }

    build() {
      return {
        vertices: new Float32Array(this.verts),
        indices: new Uint16Array(this.indices),
        indexCount: this.indices.length,
      };
    }
  }

  // ==========================
  // 3. Scene Construction
  // ==========================
  function buildWorldScene() {
    const mb = new MeshBuilder();
    const rng = createRng(20251225);

    // --- A. Snowy Valley Terrain (60 x 60 grid) ---
    const gridN = 60;
    const extent = 26;
    const step = (extent * 2) / gridN;
    const baseIdx = mb.vCount;

    for (let iz = 0; iz <= gridN; iz++) {
      const z = -extent + iz * step;
      for (let ix = 0; ix <= gridN; ix++) {
        const x = -extent + ix * step;
        const y = getTerrainHeight(x, z);

        // Central-difference normal
        const eps = 0.25;
        const hx1 = getTerrainHeight(x + eps, z);
        const hx0 = getTerrainHeight(x - eps, z);
        const hz1 = getTerrainHeight(x, z + eps);
        const hz0 = getTerrainHeight(x, z - eps);
        let nx = hx0 - hx1;
        let ny = 2 * eps;
        let nz = hz0 - hz1;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        nx /= nLen; ny /= nLen; nz /= nLen;

        // Subtle cool-blue snow tint in hollows, crisp moonlit white on crests
        const crest = clamp((y + 0.3) * 0.28, 0, 1);
        const r = lerp(0.76, 0.93, crest);
        const g = lerp(0.83, 0.96, crest);
        const b = lerp(0.93, 1.00, crest);

        mb.addVertex(x, y, z, nx, ny, nz, r, g, b, 0, 1);
      }
    }
    const row = gridN + 1;
    for (let iz = 0; iz < gridN; iz++) {
      for (let ix = 0; ix < gridN; ix++) {
        const a = baseIdx + iz * row + ix;
        const b = a + 1;
        const c = a + row;
        const d = c + 1;
        mb.addTri(a, c, b);
        mb.addTri(b, c, d);
      }
    }

    // --- B. Frozen Reflective Pond (at x=2.7, z=2.5, y=-0.10) ---
    const pondY = -0.10;
    const pondSegs = 32;
    const pondCenter = mb.addVertex(2.7, pondY, 2.5, 0, 1, 0, 0.28, 0.44, 0.62, 0.04, 2);
    for (let i = 0; i < pondSegs; i++) {
      const a0 = (i / pondSegs) * Math.PI * 2;
      const a1 = ((i + 1) / pondSegs) * Math.PI * 2;
      const p0 = mb.addVertex(2.7 + Math.cos(a0) * 2.55, pondY, 2.5 + Math.sin(a0) * 1.85, 0, 1, 0, 0.36, 0.52, 0.70, 0.04, 2);
      const p1 = mb.addVertex(2.7 + Math.cos(a1) * 2.55, pondY, 2.5 + Math.sin(a1) * 1.85, 0, 1, 0, 0.36, 0.52, 0.70, 0.04, 2);
      mb.addTri(pondCenter, p1, p0);
    }

    // --- C. Grand Centerpiece Christmas Tree (x=-2.2, z=-0.8) ---
    const tx = -2.2, tz = -0.8;
    const ty = getTerrainHeight(tx, tz);
    // Trunk
    mb.addCylinder(tx, ty - 0.1, tz, 0.28, 0.22, 1.0, 10, [0.30, 0.18, 0.10], 0, 0);
    // 6 layered scalloped pine tiers
    const tiers = [
      { y: 0.65, r: 1.95, h: 1.35, lobes: 11 },
      { y: 1.55, r: 1.62, h: 1.25, lobes: 10 },
      { y: 2.38, r: 1.30, h: 1.12, lobes: 9 },
      { y: 3.10, r: 0.98, h: 0.98, lobes: 8 },
      { y: 3.74, r: 0.68, h: 0.84, lobes: 7 },
      { y: 4.30, r: 0.40, h: 0.68, lobes: 6 },
    ];
    tiers.forEach((t, idx) => {
      mb.addPineTier(
        tx, ty + t.y, tz, t.r, t.h, t.lobes,
        [0.07, 0.24 + idx * 0.015, 0.14],
        [0.82, 0.90, 0.97],
        idx * 0.42
      );
    });
    // Radiant 3D Star Topper
    mb.addStar3D(tx, ty + 5.18, tz, 0.36, 0.15, 0.09, [1.0, 0.88, 0.42], 1.0);

    // 3D Ornaments hanging on the Christmas tree
    const ornamentPalette = [
      [0.86, 0.16, 0.22], // ruby red
      [0.95, 0.76, 0.30], // champagne gold
      [0.88, 0.94, 1.00], // pearl silver
      [0.24, 0.58, 0.92], // winter sapphire
    ];
    for (let i = 0; i < 28; i++) {
      const f = i / 28;
      const h = 0.88 + f * 3.55;
      const r = lerp(1.78, 0.36, f);
      const ang = i * 2.39996; // golden angle
      const ox = tx + Math.cos(ang) * r;
      const oz = tz + Math.sin(ang) * r;
      const col = ornamentPalette[i % ornamentPalette.length];
      mb.addSphere(ox, ty + h, oz, 0.095, 6, 8, col, 0.35, 0);
    }

    // Gift boxes under the Christmas tree
    const gifts = [
      { dx: -0.95, dz:  0.85, sx: 0.52, sy: 0.42, sz: 0.48, rot: 0.3,  box: [0.76, 0.16, 0.20], rib: [0.96, 0.80, 0.34] },
      { dx:  0.78, dz:  0.92, sx: 0.46, sy: 0.36, sz: 0.46, rot: -0.4, box: [0.16, 0.42, 0.34], rib: [0.95, 0.88, 0.72] },
      { dx: -0.22, dz:  1.18, sx: 0.38, sy: 0.32, sz: 0.42, rot: 0.15, box: [0.88, 0.72, 0.32], rib: [0.78, 0.18, 0.22] },
      { dx:  1.15, dz:  0.22, sx: 0.42, sy: 0.50, sz: 0.36, rot: 0.55, box: [0.22, 0.36, 0.62], rib: [0.94, 0.84, 0.48] },
      { dx: -1.18, dz: -0.20, sx: 0.44, sy: 0.34, sz: 0.40, rot: -0.2, box: [0.68, 0.22, 0.28], rib: [0.92, 0.94, 0.98] },
    ];
    gifts.forEach((g) => {
      const gx = tx + g.dx, gz = tz + g.dz;
      const gy = getTerrainHeight(gx, gz);
      mb.addBox(gx, gy + g.sy * 0.5, gz, g.sx, g.sy, g.sz, g.box, g.rot, 0.05, 0);
      // Cross ribbons
      mb.addBox(gx, gy + g.sy * 0.5, gz, g.sx + 0.03, g.sy + 0.02, 0.07, g.rib, g.rot, 0.12, 0);
      mb.addBox(gx, gy + g.sy * 0.5, gz, 0.07, g.sy + 0.02, g.sz + 0.03, g.rib, g.rot, 0.12, 0);
    });

    // --- D. Cozy Nordic Wooden Cabin (x=3.4, z=-2.5, rotated toward clearing) ---
    const cx = 3.4, cz = -2.5;
    const cy = getTerrainHeight(cx, cz);
    const cabRot = -0.52; // faces toward (-x, +z) clearing
    const cosC = Math.cos(cabRot), sinC = Math.sin(cabRot);
    const cabPt = (lx, ly, lz) => [
      cx + lx * cosC + lz * sinC,
      cy + ly,
      cz - lx * sinC + lz * cosC,
    ];
    const addCabBox = (lx, ly, lz, sx, sy, sz, col, emissive = 0, matType = 0) => {
      const p = cabPt(lx, ly, lz);
      mb.addBox(p[0], p[1], p[2], sx, sy, sz, col, cabRot, emissive, matType);
    };

    // Stone foundation
    addCabBox(0, 0.16, 0, 3.25, 0.45, 2.75, [0.32, 0.34, 0.38]);
    // Main warm cedar log walls
    addCabBox(0, 1.18, 0, 3.05, 1.65, 2.55, [0.42, 0.25, 0.15]);
    // Horizontal decorative log trim beams
    for (let i = 0; i < 4; i++) {
      addCabBox(0, 0.58 + i * 0.40, 0, 3.12, 0.08, 2.62, [0.34, 0.19, 0.11]);
    }
    // Front wooden porch floor & pillars
    addCabBox(0, 0.28, 1.68, 2.90, 0.16, 0.90, [0.36, 0.22, 0.13]);
    addCabBox(-1.25, 1.12, 2.02, 0.12, 1.60, 0.12, [0.34, 0.20, 0.12]);
    addCabBox( 1.25, 1.12, 2.02, 0.12, 1.60, 0.12, [0.34, 0.20, 0.12]);
    // Porch warm hanging lantern
    const porchLamp = cabPt(0, 1.72, 1.95);
    mb.addSphere(porchLamp[0], porchLamp[1], porchLamp[2], 0.11, 6, 8, [1.0, 0.82, 0.42], 1.0);

    // Gable end triangles (front & back)
    const wallCol = [0.40, 0.24, 0.14];
    const gFL = cabPt(-1.52, 2.00,  1.27), gFR = cabPt(1.52, 2.00,  1.27), gFT = cabPt(0, 3.35,  1.27);
    const gBL = cabPt(-1.52, 2.00, -1.27), gBR = cabPt(1.52, 2.00, -1.27), gBT = cabPt(0, 3.35, -1.27);
    mb.addFlatTri(gFL, gFR, gFT, wallCol);
    mb.addFlatTri(gBR, gBL, gBT, wallCol);

    // Pitched Roof (dark wood underside + thick snow blanket on top)
    const roofOverZ = 2.25; // extends over porch
    const roofBackZ = -1.62;
    const eaveX = 1.98, eaveY = 1.82, ridgeY = 3.52;
    const snowThick = 0.20;
    const roofSnow = [0.90, 0.94, 0.99];
    const roofWood = [0.24, 0.14, 0.09];

    // Left roof slope (snow top)
    mb.addFlatQuad(
      cabPt(-eaveX, eaveY + snowThick, roofOverZ),
      cabPt(0, ridgeY + snowThick, roofOverZ),
      cabPt(0, ridgeY + snowThick, roofBackZ),
      cabPt(-eaveX, eaveY + snowThick, roofBackZ),
      roofSnow, 0, 1
    );
    // Right roof slope (snow top)
    mb.addFlatQuad(
      cabPt(0, ridgeY + snowThick, roofOverZ),
      cabPt(eaveX, eaveY + snowThick, roofOverZ),
      cabPt(eaveX, eaveY + snowThick, roofBackZ),
      cabPt(0, ridgeY + snowThick, roofBackZ),
      roofSnow, 0, 1
    );
    // Roof undersides (warm dark timber ceiling under eaves & porch)
    mb.addFlatQuad(
      cabPt(-eaveX, eaveY, roofBackZ),
      cabPt(0, ridgeY, roofBackZ),
      cabPt(0, ridgeY, roofOverZ),
      cabPt(-eaveX, eaveY, roofOverZ),
      roofWood
    );
    mb.addFlatQuad(
      cabPt(0, ridgeY, roofBackZ),
      cabPt(eaveX, eaveY, roofBackZ),
      cabPt(eaveX, eaveY, roofOverZ),
      cabPt(0, ridgeY, roofOverZ),
      roofWood
    );
    // Front & back roof fascia thickness
    mb.addFlatQuad(cabPt(-eaveX, eaveY, roofOverZ), cabPt(0, ridgeY, roofOverZ), cabPt(0, ridgeY + snowThick, roofOverZ), cabPt(-eaveX, eaveY + snowThick, roofOverZ), roofWood);
    mb.addFlatQuad(cabPt(0, ridgeY, roofOverZ), cabPt(eaveX, eaveY, roofOverZ), cabPt(eaveX, eaveY + snowThick, roofOverZ), cabPt(0, ridgeY + snowThick, roofOverZ), roofWood);
    mb.addFlatQuad(cabPt(0, ridgeY, roofBackZ), cabPt(-eaveX, eaveY, roofBackZ), cabPt(-eaveX, eaveY + snowThick, roofBackZ), cabPt(0, ridgeY + snowThick, roofBackZ), roofWood);
    mb.addFlatQuad(cabPt(eaveX, eaveY, roofBackZ), cabPt(0, ridgeY, roofBackZ), cabPt(0, ridgeY + snowThick, roofBackZ), cabPt(eaveX, eaveY + snowThick, roofBackZ), roofWood);

    // Stone Chimney
    addCabBox(0.95, 3.05, -0.55, 0.56, 1.55, 0.56, [0.36, 0.36, 0.40]);
    addCabBox(0.95, 3.86, -0.55, 0.66, 0.14, 0.66, [0.88, 0.92, 0.98], 0, 1);

    // Front Door + Miniature Wreath
    addCabBox(0, 0.96, 1.29, 0.72, 1.24, 0.08, [0.28, 0.15, 0.09]);
    const wreathPos = cabPt(0, 1.15, 1.36);
    mb.addSphere(wreathPos[0], wreathPos[1], wreathPos[2], 0.15, 6, 8, [0.10, 0.36, 0.18], 0.08);
    mb.addSphere(wreathPos[0], wreathPos[1] - 0.11, wreathPos[2] + 0.04, 0.055, 5, 6, [0.85, 0.15, 0.18], 0.25);

    // Warm Glowing Windows (front left, front right, left side, right side, attic)
    const winGlow = [1.0, 0.76, 0.34];
    const winFrame = [0.22, 0.13, 0.08];
    // Front left & right windows
    [-0.92, 0.92].forEach((wx) => {
      addCabBox(wx, 1.18, 1.29, 0.62, 0.66, 0.08, winFrame);
      addCabBox(wx, 1.18, 1.31, 0.50, 0.54, 0.06, winGlow, 1.0);
      addCabBox(wx, 1.18, 1.34, 0.52, 0.05, 0.04, winFrame);
      addCabBox(wx, 1.18, 1.34, 0.05, 0.56, 0.04, winFrame);
      addCabBox(wx, 0.83, 1.36, 0.68, 0.08, 0.14, [0.90, 0.94, 0.99], 0, 1); // snow sill
    });
    // Left side window (faces Christmas tree!)
    addCabBox(-1.54, 1.18, 0.0, 0.08, 0.68, 0.78, winFrame);
    addCabBox(-1.56, 1.18, 0.0, 0.06, 0.56, 0.66, winGlow, 1.0);
    addCabBox(-1.59, 1.18, 0.0, 0.04, 0.58, 0.05, winFrame);
    addCabBox(-1.59, 1.18, 0.0, 0.04, 0.05, 0.68, winFrame);
    // Attic gable window
    addCabBox(0, 2.52, 1.29, 0.44, 0.44, 0.08, winFrame);
    addCabBox(0, 2.52, 1.31, 0.34, 0.34, 0.06, winGlow, 0.95);

    // --- E. Warm Nordic Lantern Posts along the Snowy Path ---
    const lanternCoords = [
      { x:  0.65, z: -0.95 },
      { x: -0.35, z:  2.25 },
      { x:  4.95, z:  0.65 },
    ];
    const lanternLightPos = [];
    lanternCoords.forEach((lc) => {
      const ly = getTerrainHeight(lc.x, lc.z);
      const iron = [0.14, 0.16, 0.20];
      mb.addCylinder(lc.x, ly - 0.05, lc.z, 0.09, 0.055, 0.35, 8, iron);
      mb.addCylinder(lc.x, ly + 0.28, lc.z, 0.045, 0.035, 1.85, 8, iron);
      // Lantern head
      mb.addBox(lc.x, ly + 2.26, lc.z, 0.26, 0.34, 0.26, [1.0, 0.80, 0.38], 0.3, 1.0);
      mb.addCylinder(lc.x, ly + 2.44, lc.z, 0.22, 0.03, 0.18, 6, iron);
      // Little snow cap on lantern
      mb.addCylinder(lc.x, ly + 2.55, lc.z, 0.14, 0.02, 0.09, 6, [0.90, 0.94, 0.99], 0, 1);
      lanternLightPos.push([lc.x, ly + 2.26, lc.z]);
    });

    // --- F. 3D Snowman near the clearing (x=0.35, z=1.15) ---
    const sx = 0.35, sz = 1.15;
    const sy = getTerrainHeight(sx, sz);
    const snowCol = [0.91, 0.95, 0.99];
    mb.addSphere(sx, sy + 0.38, sz, 0.44, 10, 14, snowCol, 0, 1);
    mb.addSphere(sx, sy + 0.96, sz, 0.32, 9, 12, snowCol, 0, 1);
    mb.addSphere(sx, sy + 1.40, sz, 0.22, 8, 12, snowCol, 0, 1);
    // Scarf
    mb.addCylinder(sx, sy + 1.17, sz, 0.24, 0.24, 0.11, 12, [0.78, 0.14, 0.18]);
    // Top hat
    mb.addCylinder(sx, sy + 1.57, sz, 0.28, 0.28, 0.05, 12, [0.12, 0.13, 0.16]);
    mb.addCylinder(sx, sy + 1.62, sz, 0.17, 0.19, 0.30, 12, [0.12, 0.13, 0.16]);
    mb.addCylinder(sx, sy + 1.63, sz, 0.18, 0.18, 0.06, 12, [0.80, 0.16, 0.20]);
    // Eyes & Carrot Nose (facing +Z/+X slightly)
    mb.addSphere(sx - 0.07, sy + 1.44, sz + 0.19, 0.028, 5, 6, [0.08, 0.08, 0.10]);
    mb.addSphere(sx + 0.07, sy + 1.44, sz + 0.19, 0.028, 5, 6, [0.08, 0.08, 0.10]);
    mb.addBox(sx, sy + 1.38, sz + 0.26, 0.06, 0.06, 0.22, [0.94, 0.44, 0.10], 0, 0.08);
    // Buttons
    mb.addSphere(sx, sy + 1.04, sz + 0.30, 0.032, 5, 6, [0.08, 0.08, 0.10]);
    mb.addSphere(sx, sy + 0.88, sz + 0.31, 0.032, 5, 6, [0.08, 0.08, 0.10]);

    // --- G. Lakeside Wooden Bench (x=0.8, z=3.7) ---
    const bx = 0.75, bz = 3.65;
    const by = getTerrainHeight(bx, bz);
    const bRot = 0.55;
    mb.addBox(bx, by + 0.42, bz, 1.30, 0.08, 0.44, [0.38, 0.23, 0.14], bRot);
    mb.addBox(bx, by + 0.48, bz, 1.24, 0.05, 0.38, [0.90, 0.94, 0.99], bRot, 0, 1); // snow dusting
    mb.addBox(bx, by + 0.20, bz, 1.05, 0.40, 0.36, [0.16, 0.17, 0.20], bRot);

    // --- H. Surrounding Snow-Laden Pine Forest (36 trees) ---
    let placed = 0;
    let attempts = 0;
    while (placed < 36 && attempts < 400) {
      attempts++;
      const angle = rng() * Math.PI * 2;
      const radius = 6.4 + rng() * 14.5;
      const fx = Math.cos(angle) * radius;
      const fz = Math.sin(angle) * radius;
      // Keep clear of the front-center camera sightline
      if (fz > 4.2 && Math.abs(fx) < 3.6 && radius < 11.5) continue;
      // Keep clear of cabin, pond, and centerpiece tree
      if (Math.hypot(fx - cx, fz - cz) < 4.3) continue;
      if (Math.hypot(fx - 2.7, fz - 2.5) < 3.5) continue;
      if (Math.hypot(fx - tx, fz - tz) < 3.5) continue;

      const fy = getTerrainHeight(fx, fz);
      const scale = 0.65 + rng() * 0.95;
      mb.addCylinder(fx, fy - 0.12, fz, 0.14 * scale, 0.10 * scale, 0.72 * scale, 6, [0.26, 0.16, 0.10]);
      const pCol = [0.06 + rng() * 0.03, 0.18 + rng() * 0.07, 0.12 + rng() * 0.04];
      const sCol = [0.80, 0.88, 0.96];
      mb.addPineTier(fx, fy + 0.45 * scale, fz, 1.15 * scale, 1.15 * scale, 7, pCol, sCol, rng() * 6.28);
      mb.addPineTier(fx, fy + 1.25 * scale, fz, 0.86 * scale, 1.05 * scale, 6, pCol, sCol, rng() * 6.28);
      mb.addPineTier(fx, fy + 1.98 * scale, fz, 0.56 * scale, 0.95 * scale, 6, pCol, sCol, rng() * 6.28);
      placed++;
    }

    // Chimney top world position (for smoke emitter)
    const chimneyTop = cabPt(0.95, 3.96, -0.55);
    const cabinFrontLight = cabPt(0, 1.65, 2.05);
    const cabinSideLight = cabPt(-1.95, 1.25, 0.0);

    return {
      mesh: mb.build(),
      treePos: [tx, ty, tz],
      chimneyTop,
      pointLights: [
        cabinFrontLight,
        cabinSideLight,
        [tx, ty + 2.4, tz],
        lanternLightPos[0],
        lanternLightPos[1],
        lanternLightPos[2],
      ],
    };
  }

  // ==========================
  // 4. GLSL Shaders (WebGL 1.0)
  // ==========================
  const SKY_VS = `
    attribute vec2 aPos;
    varying vec2 vNdc;
    void main() {
      vNdc = aPos;
      gl_Position = vec4(aPos, 0.9999, 1.0);
    }
  `;

  const SKY_FS = `
    precision highp float;
    varying vec2 vNdc;
    uniform float uTime;
    uniform float uAurora;
    uniform vec3 uCamRight;
    uniform vec3 uCamUp;
    uniform vec3 uCamFwd;
    uniform float uTanHalfFov;
    uniform float uAspect;

    float hash21(vec2 p) {
      p = fract(p * vec2(123.34, 456.21));
      p += dot(p, p + 45.32);
      return fract(p.x * p.y);
    }

    float noise2(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      float a = hash21(i);
      float b = hash21(i + vec2(1.0, 0.0));
      float c = hash21(i + vec2(0.0, 1.0));
      float d = hash21(i + vec2(1.0, 1.0));
      return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
    }

    void main() {
      vec3 dir = normalize(
        uCamFwd +
        uCamRight * (vNdc.x * uAspect * uTanHalfFov) +
        uCamUp * (vNdc.y * uTanHalfFov)
      );

      float elev = clamp(dir.y, -0.2, 1.0);
      // Serene midnight indigo to crisp arctic horizon
      vec3 zenith = vec3(0.018, 0.035, 0.085);
      vec3 midSky = vec3(0.045, 0.082, 0.165);
      vec3 horizon = vec3(0.095, 0.145, 0.245);

      vec3 col = mix(horizon, midSky, smoothstep(-0.02, 0.28, elev));
      col = mix(col, zenith, smoothstep(0.25, 0.85, elev));

      // Procedural Aurora Borealis (curtains in emerald-teal & arctic cyan)
      if (uAurora > 0.01 && dir.y > 0.02) {
        vec2 uv = dir.xz / (dir.y + 0.34);
        float t = uTime * 0.14;
        float w1 = sin(uv.x * 1.35 + t + noise2(uv * 1.1 + t * 0.4) * 2.4);
        float w2 = sin(uv.x * 2.1 - t * 0.8 + uv.y * 0.9 + noise2(uv * 1.8 - t * 0.3) * 1.8);
        float band1 = exp(-abs(uv.y + 1.05 + w1 * 0.42) * 2.8);
        float band2 = exp(-abs(uv.y + 0.42 + w2 * 0.36) * 3.5);
        float rays = 0.55 + 0.45 * noise2(vec2(uv.x * 6.5 + t * 0.6, uv.y * 1.2));
        float elevFade = smoothstep(0.03, 0.20, dir.y) * smoothstep(0.90, 0.24, dir.y);
        float curtain = (band1 * 0.90 + band2 * 0.65) * rays * elevFade * uAurora;

        vec3 auroraEmerald = vec3(0.14, 0.90, 0.64);
        vec3 auroraCyan = vec3(0.22, 0.68, 0.98);
        vec3 auroraCol = mix(auroraEmerald, auroraCyan, clamp(dir.y * 1.35, 0.0, 1.0));
        col += auroraCol * curtain * 0.62;
      }

      // Procedural Crescent Moon + Lunar Halo (visible in panoramic & aurora views)
      vec3 moonDir = normalize(vec3(-0.34, 0.24, -0.91));
      float cosA = dot(dir, moonDir);
      // Soft atmospheric moon glow
      col += vec3(0.30, 0.44, 0.70) * pow(max(cosA, 0.0), 16.0) * 0.42;
      col += vec3(0.76, 0.85, 0.98) * pow(max(cosA, 0.0), 160.0) * 0.55;

      // Crisp crescent shape in moon tangent space
      vec3 moonRight = normalize(cross(vec3(0.0, 1.0, 0.0), moonDir));
      vec3 moonUp = cross(moonDir, moonRight);
      vec2 mUv = vec2(dot(dir, moonRight), dot(dir, moonUp));
      if (cosA > 0.98) {
        float outer = 1.0 - smoothstep(0.044, 0.048, length(mUv));
        float inner = 1.0 - smoothstep(0.038, 0.043, length(mUv - vec2(0.018, 0.011)));
        float crescent = clamp(outer - inner, 0.0, 1.0);
        col = mix(col, vec3(0.99, 0.97, 0.90), crescent);
      }

      gl_FragColor = vec4(col, 1.0);
    }
  `;

  const SCENE_VS = `
    attribute vec3 aPos;
    attribute vec3 aNormal;
    attribute vec3 aColor;
    attribute vec2 aMat;

    uniform mat4 uViewProj;

    varying vec3 vWorldPos;
    varying vec3 vNormal;
    varying vec3 vColor;
    varying vec2 vMat;

    void main() {
      vWorldPos = aPos;
      vNormal = normalize(aNormal);
      vColor = aColor;
      vMat = aMat;
      gl_Position = uViewProj * vec4(aPos, 1.0);
    }
  `;

  const SCENE_FS = `
    precision highp float;

    varying vec3 vWorldPos;
    varying vec3 vNormal;
    varying vec3 vColor;
    varying vec2 vMat;

    uniform vec3 uCamPos;
    uniform float uTime;
    uniform float uAurora;
    uniform vec3 uLights[6];
    uniform vec3 uLightCols[6];

    float hash31(vec3 p) {
      p = fract(p * vec3(443.897, 441.423, 437.195));
      p += dot(p, p.yzx + 19.19);
      return fract((p.x + p.y) * p.z);
    }

    vec3 acesToneMap(vec3 x) {
      return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
    }

    void main() {
      vec3 N = normalize(vNormal);
      vec3 V = normalize(uCamPos - vWorldPos);

      float emissive = vMat.x;
      float matType = vMat.y;

      // Hemisphere ambient (midnight sky + subtle cold ground bounce)
      vec3 hemiSky = vec3(0.18, 0.25, 0.42) + vec3(0.02, 0.08, 0.07) * uAurora;
      vec3 hemiGnd = vec3(0.06, 0.08, 0.14);
      vec3 ambient = mix(hemiGnd, hemiSky, N.y * 0.5 + 0.5);

      // Silvery directional moonlight (with soft wrap on snow)
      vec3 moonDir = normalize(vec3(-0.36, 0.48, -0.80));
      float rawMoon = dot(N, moonDir);
      float moonDiff = (matType > 0.5 && matType < 1.5)
        ? max((rawMoon + 0.28) / 1.28, 0.0)
        : max(rawMoon, 0.0);
      vec3 Hmoon = normalize(moonDir + V);
      float moonSpec = pow(max(dot(N, Hmoon), 0.0), matType > 1.5 ? 64.0 : 18.0);

      vec3 lit = vColor * (ambient + vec3(0.38, 0.50, 0.72) * moonDiff);
      lit += vec3(0.55, 0.70, 0.95) * moonSpec * (matType > 1.5 ? 0.55 : 0.12);

      // 6 Dynamic Warm Point Lights (cabin windows, tree, path lanterns)
      for (int i = 0; i < 6; i++) {
        vec3 toL = uLights[i] - vWorldPos;
        float dist = length(toL);
        vec3 L = toL / max(dist, 0.001);
        float atten = 1.0 / (1.0 + 0.18 * dist + 0.095 * dist * dist);
        float ndl = max(dot(N, L), 0.0);
        // Gentle wrap lighting for soft snow scattering
        float wrap = max((dot(N, L) + 0.32) / 1.32, 0.0);
        lit += vColor * uLightCols[i] * mix(ndl, wrap, 0.45) * atten * 1.15;

        // Warm ice reflection on frozen pond
        if (matType > 1.5) {
          vec3 H = normalize(L + V);
          float iceSpec = pow(max(dot(N, H), 0.0), 42.0);
          lit += uLightCols[i] * iceSpec * atten * 1.45;
        }
      }

      // Procedural Snow Crystal Sparkle (matType == 1)
      if (matType > 0.5 && matType < 1.5) {
        vec3 cell = floor(vWorldPos * 14.0);
        float rnd = hash31(cell);
        if (rnd > 0.945) {
          float glint = pow(max(dot(normalize(V + moonDir), N), 0.0), 6.0);
          float shimmer = 0.5 + 0.5 * sin(uTime * 2.8 + rnd * 62.8 + dot(V, vec3(9.0, 4.0, 7.0)));
          lit += vec3(0.85, 0.94, 1.0) * glint * shimmer * 0.65;
        }
      }

      // Frozen Pond Fresnel Reflection (matType == 2)
      if (matType > 1.5) {
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
        vec3 skyRefl = mix(vec3(0.10, 0.18, 0.32), vec3(0.16, 0.52, 0.48), uAurora * 0.45);
        lit = mix(lit, skyRefl, fresnel * 0.65);
      }

      // Emissive surfaces (cabin windows, star, lanterns)
      lit = mix(lit, vColor * 1.45, clamp(emissive, 0.0, 1.0));

      // ACES Filmic Tone Mapping for rich, non-clipped warm snow & lantern highlights
      lit = acesToneMap(lit * 1.12);

      // Exponential Midnight Distance Fog
      float dist = length(uCamPos - vWorldPos);
      float fog = 1.0 - exp(-pow(dist * 0.036, 1.85));
      vec3 fogCol = vec3(0.055, 0.095, 0.175);
      vec3 finalCol = mix(lit, fogCol, clamp(fog, 0.0, 0.94));

      gl_FragColor = vec4(finalCol, 1.0);
    }
  `;

  const PARTICLE_VS = `
    attribute vec3 aPos;
    attribute vec4 aColor;
    attribute float aSize;

    uniform mat4 uViewProj;
    uniform float uScale;

    varying vec4 vColor;

    void main() {
      vColor = aColor;
      vec4 clip = uViewProj * vec4(aPos, 1.0);
      gl_Position = clip;
      float w = max(clip.w, 0.6);
      gl_PointSize = clamp((aSize * uScale) / w, 1.2, 42.0);
    }
  `;

  const PARTICLE_FS = `
    precision mediump float;
    varying vec4 vColor;

    void main() {
      vec2 d = gl_PointCoord - vec2(0.5);
      float r = length(d) * 2.0;
      if (r > 1.0) discard;
      float soft = exp(-r * r * 3.4);
      float core = smoothstep(0.45, 0.0, r) * 0.45;
      gl_FragColor = vec4(vColor.rgb, vColor.a * clamp(soft + core, 0.0, 1.0));
    }
  `;

  function compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const err = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error('Shader compile error: ' + err);
    }
    return sh;
  }

  function createProgram(gl, vsSrc, fsSrc) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const err = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error('Program link error: ' + err);
    }
    return prog;
  }

  // ==========================
  // 5. Procedural Web Audio Music Box ("Silent Night" 平安夜)
  // ==========================
  class SilentNightMusicBox {
    constructor() {
      this.ctx = null;
      this.playing = false;
      this.timer = null;
      this.stepIdx = 0;
      // "Silent Night" in C major (MIDI note, beats)
      this.melody = [
        [67, 1.5], [69, 0.5], [67, 1.0], [64, 3.0],
        [67, 1.5], [69, 0.5], [67, 1.0], [64, 3.0],
        [74, 2.0], [74, 1.0], [71, 3.0],
        [72, 2.0], [72, 1.0], [67, 3.0],
        [69, 2.0], [69, 1.0], [72, 1.5], [71, 0.5], [69, 1.0],
        [67, 1.5], [69, 0.5], [67, 1.0], [64, 3.0],
        [69, 2.0], [69, 1.0], [72, 1.5], [71, 0.5], [69, 1.0],
        [67, 1.5], [69, 0.5], [67, 1.0], [64, 3.0],
        [74, 2.0], [74, 1.0], [77, 1.5], [74, 0.5], [71, 1.0],
        [72, 3.0], [76, 3.0],
        [72, 1.5], [67, 0.5], [64, 1.0], [67, 1.5], [65, 0.5], [62, 1.0],
        [60, 5.0], [0, 1.0],
      ];
      this.bass = [
        48, 48, 48, 48, 48, 48, 48, 48,
        55, 55, 55, 48, 48, 48,
        53, 53, 53, 53, 53, 48, 48, 48, 48,
        53, 53, 53, 53, 53, 48, 48, 48, 48,
        55, 55, 55, 55, 55, 48, 48,
        48, 48, 48, 55, 55, 55, 48, 0,
      ];
    }

    midiToFreq(m) {
      return 440 * Math.pow(2, (m - 69) / 12);
    }

    playBell(midi, gainLevel, duration) {
      if (!this.ctx || !midi) return;
      const now = this.ctx.currentTime;
      const freq = this.midiToFreq(midi);

      const osc = this.ctx.createOscillator();
      const overtone = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const overGain = this.ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now);
      overtone.type = 'triangle';
      overtone.frequency.setValueAtTime(freq * 2.0, now);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(gainLevel, now + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

      overGain.gain.setValueAtTime(0.0001, now);
      overGain.gain.exponentialRampToValueAtTime(gainLevel * 0.22, now + 0.012);
      overGain.gain.exponentialRampToValueAtTime(0.0001, now + duration * 0.45);

      osc.connect(gain);
      overtone.connect(overGain);
      overGain.connect(gain);
      gain.connect(this.ctx.destination);

      osc.start(now);
      overtone.start(now);
      osc.stop(now + duration + 0.05);
      overtone.stop(now + duration + 0.05);
    }

    scheduleNext() {
      if (!this.playing) return;
      const [note, beats] = this.melody[this.stepIdx];
      const bassNote = this.bass[this.stepIdx];
      const beatMs = 540;
      if (note > 0) this.playBell(note + 12, 0.075, Math.max(1.4, beats * 0.72));
      if (bassNote > 0 && (this.stepIdx % 3 === 0 || beats >= 2.0)) {
        this.playBell(bassNote, 0.032, 2.2);
      }
      this.stepIdx = (this.stepIdx + 1) % this.melody.length;
      this.timer = window.setTimeout(() => this.scheduleNext(), beats * beatMs);
    }

    start() {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return false;
      if (!this.ctx) this.ctx = new AudioCtx();
      if (this.ctx.state === 'suspended') this.ctx.resume();
      if (this.playing) return true;
      this.playing = true;
      this.scheduleNext();
      return true;
    }

    stop() {
      this.playing = false;
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    }

    toggle() {
      if (this.playing) {
        this.stop();
        return false;
      }
      return this.start();
    }
  }

  // ==========================
  // 6. Main 3D Engine Controller
  // ==========================
  const CAMERA_PRESETS = {
    panoramic: { yaw: 0.34, pitch: 0.24, dist: 12.8, target: [0.4, 1.7, -0.4] },
    cabin:     { yaw: -0.42, pitch: 0.16, dist: 6.8,  target: [2.9, 1.4, -2.0] },
    tree:      { yaw: -0.58, pitch: 0.14, dist: 7.5,  target: [-2.1, 2.55, -0.8] },
    aurora:    { yaw: 0.12, pitch: -0.06, dist: 10.2, target: [0.2, 4.4, -2.5] },
  };

  class ChristmasNightEngine {
    constructor(canvas, container) {
      this.canvas = canvas;
      this.container = container;
      this.gl = null;
      this.fallback2d = null;
      this.active = false;
      this.rafId = 0;
      this.lastTime = 0;
      this.elapsed = 0;
      this.frameCount = 0;
      this.fps = 60;
      this.fpsAccum = 0;
      this.fpsFrames = 0;

      // Scene state
      this.lightMode = 'warm';     // 'warm' | 'breathe' | 'festive'
      this.snowLevel = 'medium';   // 'gentle' | 'medium' | 'heavy'
      this.auroraEnabled = true;
      this.auroraSmooth = 1.0;
      this.autoOrbit = true;
      this.music = new SilentNightMusicBox();

      // Orbit Camera (current + smooth target)
      const p = CAMERA_PRESETS.panoramic;
      this.cam = {
        yaw: p.yaw, pitch: p.pitch, dist: p.dist,
        tx: p.target[0], ty: p.target[1], tz: p.target[2],
      };
      this.camGoal = { ...this.cam };

      // Pointer drag state
      this.dragging = false;
      this.dragMoved = false;
      this.lastPtrX = 0;
      this.lastPtrY = 0;
      this.pinchDist = 0;

      // Dynamic particle pools
      this.stars = [];
      this.snow = [];
      this.smoke = [];
      this.treeLights = [];
      this.fireflies = [];
      this.meteors = [];

      this._initGL();
      this._initParticles();
      this._bindEvents();
    }

    _initGL() {
      const opts = { antialias: true, alpha: false, powerPreference: 'high-performance' };
      const gl = this.canvas.getContext('webgl', opts) || this.canvas.getContext('experimental-webgl', opts);
      if (!gl) {
        this.fallback2d = this.canvas.getContext('2d');
        return;
      }
      this.gl = gl;

      // Compile programs
      this.skyProg = createProgram(gl, SKY_VS, SKY_FS);
      this.sceneProg = createProgram(gl, SCENE_VS, SCENE_FS);
      this.partProg = createProgram(gl, PARTICLE_VS, PARTICLE_FS);

      // Sky quad buffer
      this.skyBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.skyBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

      // Build procedural 3D world mesh
      this.world = buildWorldScene();
      this.sceneVbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.sceneVbo);
      gl.bufferData(gl.ARRAY_BUFFER, this.world.mesh.vertices, gl.STATIC_DRAW);

      this.sceneIbo = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.sceneIbo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.world.mesh.indices, gl.STATIC_DRAW);

      // Dynamic particle VBO (pos3 + col4 + size1 = 8 floats per particle)
      this.maxParticles = 2800;
      this.partData = new Float32Array(this.maxParticles * 8);
      this.partVbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partVbo);
      gl.bufferData(gl.ARRAY_BUFFER, this.partData.byteLength, gl.DYNAMIC_DRAW);

      // Cache uniform & attribute locations
      this.uSky = {
        aPos: gl.getAttribLocation(this.skyProg, 'aPos'),
        uTime: gl.getUniformLocation(this.skyProg, 'uTime'),
        uAurora: gl.getUniformLocation(this.skyProg, 'uAurora'),
        uCamRight: gl.getUniformLocation(this.skyProg, 'uCamRight'),
        uCamUp: gl.getUniformLocation(this.skyProg, 'uCamUp'),
        uCamFwd: gl.getUniformLocation(this.skyProg, 'uCamFwd'),
        uTanHalfFov: gl.getUniformLocation(this.skyProg, 'uTanHalfFov'),
        uAspect: gl.getUniformLocation(this.skyProg, 'uAspect'),
      };
      this.uScene = {
        aPos: gl.getAttribLocation(this.sceneProg, 'aPos'),
        aNormal: gl.getAttribLocation(this.sceneProg, 'aNormal'),
        aColor: gl.getAttribLocation(this.sceneProg, 'aColor'),
        aMat: gl.getAttribLocation(this.sceneProg, 'aMat'),
        uViewProj: gl.getUniformLocation(this.sceneProg, 'uViewProj'),
        uCamPos: gl.getUniformLocation(this.sceneProg, 'uCamPos'),
        uTime: gl.getUniformLocation(this.sceneProg, 'uTime'),
        uAurora: gl.getUniformLocation(this.sceneProg, 'uAurora'),
        uLights: gl.getUniformLocation(this.sceneProg, 'uLights[0]'),
        uLightCols: gl.getUniformLocation(this.sceneProg, 'uLightCols[0]'),
      };
      this.uPart = {
        aPos: gl.getAttribLocation(this.partProg, 'aPos'),
        aColor: gl.getAttribLocation(this.partProg, 'aColor'),
        aSize: gl.getAttribLocation(this.partProg, 'aSize'),
        uViewProj: gl.getUniformLocation(this.partProg, 'uViewProj'),
        uScale: gl.getUniformLocation(this.partProg, 'uScale'),
      };
    }

    _initParticles() {
      const rng = createRng(1225);

      // 1. Twinkling 3D stars on distant sky hemisphere
      for (let i = 0; i < 420; i++) {
        const theta = rng() * Math.PI * 2;
        const phi = Math.acos(0.08 + rng() * 0.92);
        const r = 46;
        const tint = rng();
        this.stars.push({
          x: Math.sin(phi) * Math.cos(theta) * r,
          y: Math.cos(phi) * r,
          z: Math.sin(phi) * Math.sin(theta) * r,
          r: tint < 0.2 ? 0.85 : tint < 0.4 ? 1.0 : 0.94,
          g: tint < 0.2 ? 0.92 : tint < 0.4 ? 0.92 : 0.96,
          b: tint < 0.2 ? 1.00 : tint < 0.4 ? 0.76 : 1.00,
          size: 2.2 + rng() * 4.5,
          phase: rng() * Math.PI * 2,
          speed: 0.9 + rng() * 2.2,
        });
      }

      // 2. 3D Falling Snowflakes (up to 1500)
      for (let i = 0; i < 1500; i++) {
        this.snow.push({
          x: (rng() - 0.5) * 32,
          y: rng() * 16,
          z: (rng() - 0.5) * 32,
          vy: 0.42 + rng() * 0.72,
          drift: 0.25 + rng() * 0.55,
          phase: rng() * Math.PI * 2,
          size: 1.6 + rng() * 3.4,
        });
      }

      // 3. Spiral Christmas Tree Fairy Lights (110 bulbs)
      const tp = this.world ? this.world.treePos : [-2.2, 0, -0.8];
      for (let i = 0; i < 110; i++) {
        const f = i / 109;
        const angle = f * Math.PI * 2 * 6.5;
        const radius = lerp(1.92, 0.26, f);
        const y = tp[1] + 0.72 + f * 4.18;
        this.treeLights.push({
          x: tp[0] + Math.cos(angle) * radius,
          y,
          z: tp[2] + Math.sin(angle) * radius,
          f,
          phase: rng() * Math.PI * 2,
          idx: i,
        });
      }

      // 4. Rising Chimney Smoke Puffs (28 puffs)
      const ch = this.world ? this.world.chimneyTop : [3.8, 3.8, -2.8];
      for (let i = 0; i < 28; i++) {
        this.smoke.push({
          age: (i / 28) * 6.5,
          life: 6.5,
          ox: ch[0], oy: ch[1], oz: ch[2],
          seed: rng() * 10,
        });
      }

      // 5. Warm Magic Dust / Fireflies drifting gently around the Christmas tree
      for (let i = 0; i < 36; i++) {
        this.fireflies.push({
          ang: rng() * Math.PI * 2,
          rad: 1.4 + rng() * 2.2,
          y: tp[1] + 0.6 + rng() * 4.2,
          speed: (rng() > 0.5 ? 1 : -1) * (0.14 + rng() * 0.22),
          phase: rng() * Math.PI * 2,
        });
      }
    }

    _bindEvents() {
      const c = this.canvas;
      c.addEventListener('pointerdown', (e) => {
        this.dragging = true;
        this.dragMoved = false;
        this.lastPtrX = e.clientX;
        this.lastPtrY = e.clientY;
        try { c.setPointerCapture(e.pointerId); } catch (_) {}
      });

      c.addEventListener('pointermove', (e) => {
        if (!this.dragging) return;
        const dx = e.clientX - this.lastPtrX;
        const dy = e.clientY - this.lastPtrY;
        if (Math.hypot(dx, dy) > 3) this.dragMoved = true;
        this.lastPtrX = e.clientX;
        this.lastPtrY = e.clientY;
        this.camGoal.yaw -= dx * 0.0065;
        this.camGoal.pitch = clamp(this.camGoal.pitch + dy * 0.005, -0.14, 0.82);
      });

      c.addEventListener('pointerup', (e) => {
        if (this.dragging && !this.dragMoved) {
          // Tap/click sky to launch a wishing shooting star!
          this.triggerShootingStar();
        }
        this.dragging = false;
        try { c.releasePointerCapture(e.pointerId); } catch (_) {}
      });

      c.addEventListener('pointercancel', () => {
        this.dragging = false;
      });

      c.addEventListener('wheel', (e) => {
        e.preventDefault();
        this.camGoal.dist = clamp(this.camGoal.dist + e.deltaY * 0.009, 4.2, 22.0);
      }, { passive: false });

      // Touch pinch-to-zoom
      c.addEventListener('touchstart', (e) => {
        if (e.touches.length === 2) {
          this.pinchDist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
          );
        }
      }, { passive: true });
      c.addEventListener('touchmove', (e) => {
        if (e.touches.length === 2) {
          const d = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
          );
          if (this.pinchDist > 0) {
            this.camGoal.dist = clamp(this.camGoal.dist - (d - this.pinchDist) * 0.03, 4.2, 22.0);
          }
          this.pinchDist = d;
        }
      }, { passive: true });

      window.addEventListener('resize', () => {
        if (this.active) this.resize();
      });
    }

    resize() {
      const rect = this.container.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.floor(rect.width * dpr);
      const h = Math.floor(rect.height * dpr);
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      if (this.gl) {
        this.gl.viewport(0, 0, w, h);
      }
    }

    setActive(on) {
      if (on === this.active) return;
      this.active = on;
      if (on) {
        this.resize();
        this.lastTime = performance.now();
        const loop = (now) => {
          if (!this.active) return;
          const dt = Math.min((now - this.lastTime) / 1000, 0.05);
          this.lastTime = now;
          this._update(dt);
          this._render();
          this.rafId = requestAnimationFrame(loop);
        };
        this.rafId = requestAnimationFrame(loop);
      } else {
        if (this.rafId) {
          cancelAnimationFrame(this.rafId);
          this.rafId = 0;
        }
        this.music.stop();
      }
    }

    setCameraPreset(name) {
      const p = CAMERA_PRESETS[name] || CAMERA_PRESETS.panoramic;
      this.camGoal.yaw = p.yaw;
      this.camGoal.pitch = p.pitch;
      this.camGoal.dist = p.dist;
      this.camGoal.tx = p.target[0];
      this.camGoal.ty = p.target[1];
      this.camGoal.tz = p.target[2];
    }

    setLightMode(mode) {
      this.lightMode = mode;
    }

    setSnowLevel(level) {
      this.snowLevel = level;
    }

    setAurora(enabled) {
      this.auroraEnabled = !!enabled;
    }

    setAutoOrbit(enabled) {
      this.autoOrbit = !!enabled;
    }

    triggerShootingStar() {
      const yaw = (Math.random() - 0.5) * 2.2;
      const startX = Math.sin(yaw) * 24 + (Math.random() - 0.5) * 10;
      const startY = 14 + Math.random() * 9;
      const startZ = -26 - Math.random() * 8;
      this.meteors.push({
        x: startX, y: startY, z: startZ,
        vx: (Math.random() > 0.5 ? 1 : -1) * (10 + Math.random() * 6),
        vy: -(4.2 + Math.random() * 2.8),
        vz: 2.0 + Math.random() * 2.0,
        age: 0,
        life: 1.45,
      });
    }

    toggleMusic() {
      return this.music.toggle();
    }

    _update(dt) {
      this.elapsed += dt;
      this.frameCount++;
      this.fpsAccum += dt;
      this.fpsFrames++;
      if (this.fpsAccum >= 0.5) {
        this.fps = Math.round(this.fpsFrames / this.fpsAccum);
        this.fpsAccum = 0;
        this.fpsFrames = 0;
      }

      // Smooth aurora fade
      const targetAurora = this.auroraEnabled ? 1.0 : 0.0;
      this.auroraSmooth = lerp(this.auroraSmooth, targetAurora, Math.min(1, dt * 2.5));

      // Gentle auto-orbit when not dragging
      if (this.autoOrbit && !this.dragging) {
        this.camGoal.yaw += dt * 0.085;
      }

      // Damped camera interpolation
      const damp = 1 - Math.exp(-dt * 5.5);
      this.cam.yaw = lerp(this.cam.yaw, this.camGoal.yaw, damp);
      this.cam.pitch = lerp(this.cam.pitch, this.camGoal.pitch, damp);
      this.cam.dist = lerp(this.cam.dist, this.camGoal.dist, damp);
      this.cam.tx = lerp(this.cam.tx, this.camGoal.tx, damp);
      this.cam.ty = lerp(this.cam.ty, this.camGoal.ty, damp);
      this.cam.tz = lerp(this.cam.tz, this.camGoal.tz, damp);

      // Snowfall animation
      const snowSpeedMul = this.snowLevel === 'heavy' ? 1.55 : this.snowLevel === 'gentle' ? 0.72 : 1.0;
      const activeSnow = this.snowLevel === 'heavy' ? 1500 : this.snowLevel === 'gentle' ? 450 : 950;
      for (let i = 0; i < activeSnow; i++) {
        const s = this.snow[i];
        s.y -= s.vy * snowSpeedMul * dt;
        s.x += Math.sin(this.elapsed * 0.7 + s.phase) * s.drift * dt;
        s.z += Math.cos(this.elapsed * 0.55 + s.phase) * s.drift * 0.7 * dt;
        if (s.y < -0.6) {
          s.y = 14.5 + Math.random() * 2.5;
          s.x = (Math.random() - 0.5) * 32;
          s.z = (Math.random() - 0.5) * 32;
        }
      }

      // Chimney smoke puffs
      for (let i = 0; i < this.smoke.length; i++) {
        const sm = this.smoke[i];
        sm.age += dt;
        if (sm.age >= sm.life) sm.age -= sm.life;
      }

      // Occasional automatic shooting star every ~18s
      if (this.meteors.length === 0 && Math.random() < dt * 0.055) {
        this.triggerShootingStar();
      }
      for (let i = this.meteors.length - 1; i >= 0; i--) {
        const m = this.meteors[i];
        m.age += dt;
        m.x += m.vx * dt;
        m.y += m.vy * dt;
        m.z += m.vz * dt;
        if (m.age >= m.life) this.meteors.splice(i, 1);
      }
    }

    _render() {
      if (!this.gl) {
        this._renderFallback2D();
        return;
      }
      const gl = this.gl;
      const w = this.canvas.width;
      const h = this.canvas.height;
      if (w < 2 || h < 2) return;

      const aspect = w / h;
      const fov = 48 * Math.PI / 180;
      const tanHalfFov = Math.tan(fov * 0.5);

      const cp = Math.cos(this.cam.pitch), sp = Math.sin(this.cam.pitch);
      const cy = Math.cos(this.cam.yaw), sy = Math.sin(this.cam.yaw);
      const eye = [
        this.cam.tx + this.cam.dist * cp * sy,
        Math.max(0.35, this.cam.ty + this.cam.dist * sp),
        this.cam.tz + this.cam.dist * cp * cy,
      ];
      const target = [this.cam.tx, this.cam.ty, this.cam.tz];
      const view = M4.lookAt(eye, target, [0, 1, 0]);
      const proj = M4.perspective(fov, aspect, 0.2, 120.0);
      const viewProj = M4.multiply(proj, view);

      // Camera basis vectors extracted from view matrix rows
      const camRight = [view[0], view[4], view[8]];
      const camUp = [view[1], view[5], view[9]];
      const camFwd = [-view[2], -view[6], -view[10]];

      gl.clearColor(0.02, 0.04, 0.09, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      // 1. Render Sky Dome + Aurora + Crescent Moon
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.useProgram(this.skyProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.skyBuf);
      gl.enableVertexAttribArray(this.uSky.aPos);
      gl.vertexAttribPointer(this.uSky.aPos, 2, gl.FLOAT, false, 0, 0);
      gl.uniform1f(this.uSky.uTime, this.elapsed);
      gl.uniform1f(this.uSky.uAurora, this.auroraSmooth);
      gl.uniform3fv(this.uSky.uCamRight, camRight);
      gl.uniform3fv(this.uSky.uCamUp, camUp);
      gl.uniform3fv(this.uSky.uCamFwd, camFwd);
      gl.uniform1f(this.uSky.uTanHalfFov, tanHalfFov);
      gl.uniform1f(this.uSky.uAspect, aspect);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // 2. Render 3D World Geometry
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.useProgram(this.sceneProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.sceneVbo);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.sceneIbo);
      const strideBytes = STRIDE * 4;
      gl.enableVertexAttribArray(this.uScene.aPos);
      gl.vertexAttribPointer(this.uScene.aPos, 3, gl.FLOAT, false, strideBytes, 0);
      gl.enableVertexAttribArray(this.uScene.aNormal);
      gl.vertexAttribPointer(this.uScene.aNormal, 3, gl.FLOAT, false, strideBytes, 12);
      gl.enableVertexAttribArray(this.uScene.aColor);
      gl.vertexAttribPointer(this.uScene.aColor, 3, gl.FLOAT, false, strideBytes, 24);
      gl.enableVertexAttribArray(this.uScene.aMat);
      gl.vertexAttribPointer(this.uScene.aMat, 2, gl.FLOAT, false, strideBytes, 36);

      // Subtle living flicker for hearth & lantern lights
      const flick1 = 0.94 + 0.06 * Math.sin(this.elapsed * 3.1) + 0.03 * Math.sin(this.elapsed * 7.3);
      const flick2 = 0.95 + 0.05 * Math.cos(this.elapsed * 2.4);
      const treePulse = this.lightMode === 'breathe'
        ? 0.65 + 0.45 * (0.5 + 0.5 * Math.sin(this.elapsed * 1.4))
        : 1.0;

      const lightPositions = new Float32Array(18);
      for (let i = 0; i < 6; i++) {
        lightPositions[i * 3]     = this.world.pointLights[i][0];
        lightPositions[i * 3 + 1] = this.world.pointLights[i][1];
        lightPositions[i * 3 + 2] = this.world.pointLights[i][2];
      }
      const lightColors = new Float32Array([
        1.10 * flick1, 0.68 * flick1, 0.26 * flick1, // cabin front warm hearth
        0.95 * flick1, 0.58 * flick1, 0.22 * flick1, // cabin side window
        0.95 * treePulse, 0.72 * treePulse, 0.34 * treePulse, // Christmas tree glow
        0.82 * flick2, 0.54 * flick2, 0.22 * flick2, // path lantern 1
        0.82 * flick2, 0.54 * flick2, 0.22 * flick2, // path lantern 2
        0.82 * flick2, 0.54 * flick2, 0.22 * flick2, // path lantern 3
      ]);

      gl.uniformMatrix4fv(this.uScene.uViewProj, false, viewProj);
      gl.uniform3fv(this.uScene.uCamPos, eye);
      gl.uniform1f(this.uScene.uTime, this.elapsed);
      gl.uniform1f(this.uScene.uAurora, this.auroraSmooth);
      gl.uniform3fv(this.uScene.uLights, lightPositions);
      gl.uniform3fv(this.uScene.uLightCols, lightColors);

      gl.drawElements(gl.TRIANGLES, this.world.mesh.indexCount, gl.UNSIGNED_SHORT, 0);

      // 3. Render Additive Glowing 3D Particles (stars, tree fairy lights, snow, smoke, fireflies, meteors)
      let pCount = 0;
      const pushP = (x, y, z, r, g, b, a, size) => {
        if (pCount >= this.maxParticles) return;
        const o = pCount * 8;
        this.partData[o] = x;
        this.partData[o + 1] = y;
        this.partData[o + 2] = z;
        this.partData[o + 3] = r;
        this.partData[o + 4] = g;
        this.partData[o + 5] = b;
        this.partData[o + 6] = a;
        this.partData[o + 7] = size;
        pCount++;
      };

      // Stars
      for (let i = 0; i < this.stars.length; i++) {
        const st = this.stars[i];
        const tw = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(this.elapsed * st.speed + st.phase));
        pushP(st.x, st.y, st.z, st.r, st.g, st.b, tw * 0.9, st.size);
      }

      // Christmas tree spiral fairy lights + star halo
      const festiveCols = [
        [1.0, 0.84, 0.36],
        [1.0, 0.30, 0.30],
        [0.32, 0.92, 0.58],
        [0.42, 0.78, 1.0],
      ];
      for (let i = 0; i < this.treeLights.length; i++) {
        const tl = this.treeLights[i];
        let col = [1.0, 0.82, 0.40];
        let alpha = 0.85 + 0.15 * Math.sin(this.elapsed * 2.2 + tl.phase);
        if (this.lightMode === 'breathe') {
          const wave = 0.5 + 0.5 * Math.sin(this.elapsed * 2.0 - tl.f * 7.0);
          alpha = 0.25 + 0.75 * wave;
          col = [1.0, 0.86, 0.52];
        } else if (this.lightMode === 'festive') {
          col = festiveCols[tl.idx % festiveCols.length];
          alpha = 0.60 + 0.40 * Math.sin(this.elapsed * 3.2 + tl.phase);
        }
        pushP(tl.x, tl.y, tl.z, col[0], col[1], col[2], alpha, 1.55);
      }
      // Radiant star topper halo
      const tp = this.world.treePos;
      const starPulse = 0.78 + 0.22 * Math.sin(this.elapsed * 2.4);
      pushP(tp[0], tp[1] + 5.18, tp[2], 1.0, 0.90, 0.52, 0.65 * starPulse, 5.2);

      // Warm magic dust / fireflies around tree
      for (let i = 0; i < this.fireflies.length; i++) {
        const ff = this.fireflies[i];
        const a = ff.ang + this.elapsed * ff.speed;
        const fy = ff.y + Math.sin(this.elapsed * 1.1 + ff.phase) * 0.25;
        const glow = 0.3 + 0.7 * (0.5 + 0.5 * Math.sin(this.elapsed * 2.6 + ff.phase));
        pushP(tp[0] + Math.cos(a) * ff.rad, fy, tp[2] + Math.sin(a) * ff.rad, 1.0, 0.88, 0.56, glow * 0.75, 1.15);
      }

      // Chimney smoke puffs
      for (let i = 0; i < this.smoke.length; i++) {
        const sm = this.smoke[i];
        const t = sm.age / sm.life;
        const sx = sm.ox + Math.sin(t * 4.0 + sm.seed) * 0.35 + t * 1.15;
        const sy = sm.oy + t * 3.4;
        const sz = sm.oz + Math.cos(t * 3.0 + sm.seed) * 0.25 - t * 0.45;
        const alpha = Math.sin(t * Math.PI) * 0.24;
        pushP(sx, sy, sz, 0.76, 0.80, 0.88, alpha, 2.2 + t * 5.2);
      }

      // Falling 3D snowflakes
      const activeSnow = this.snowLevel === 'heavy' ? 1500 : this.snowLevel === 'gentle' ? 450 : 950;
      for (let i = 0; i < activeSnow; i++) {
        const s = this.snow[i];
        pushP(s.x, s.y, s.z, 0.92, 0.96, 1.0, 0.82, s.size * 0.48);
      }

      // Shooting stars (with glowing tail particles)
      for (let i = 0; i < this.meteors.length; i++) {
        const m = this.meteors[i];
        const fade = Math.sin((m.age / m.life) * Math.PI);
        for (let k = 0; k < 10; k++) {
          const lag = k * 0.028;
          const tailFade = (1 - k / 10) * fade;
          pushP(
            m.x - m.vx * lag, m.y - m.vy * lag, m.z - m.vz * lag,
            0.95, 0.97, 1.0, tailFade * 0.95, (1 - k * 0.08) * 3.8
          );
        }
      }

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.depthMask(false);

      gl.useProgram(this.partProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.partData.subarray(0, pCount * 8));

      const pStride = 32;
      gl.enableVertexAttribArray(this.uPart.aPos);
      gl.vertexAttribPointer(this.uPart.aPos, 3, gl.FLOAT, false, pStride, 0);
      gl.enableVertexAttribArray(this.uPart.aColor);
      gl.vertexAttribPointer(this.uPart.aColor, 4, gl.FLOAT, false, pStride, 12);
      gl.enableVertexAttribArray(this.uPart.aSize);
      gl.vertexAttribPointer(this.uPart.aSize, 1, gl.FLOAT, false, pStride, 28);

      gl.uniformMatrix4fv(this.uPart.uViewProj, false, viewProj);
      gl.uniform1f(this.uPart.uScale, h * 0.14);

      gl.drawArrays(gl.POINTS, 0, pCount);

      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    // Graceful procedural 2D fallback if WebGL is unavailable
    _renderFallback2D() {
      const ctx = this.fallback2d;
      if (!ctx) return;
      const w = this.canvas.width, h = this.canvas.height;
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, '#050a18');
      grad.addColorStop(0.55, '#0e1b33');
      grad.addColorStop(1, '#182844');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      // Moon
      ctx.fillStyle = '#fbf7e6';
      ctx.beginPath();
      ctx.arc(w * 0.24, h * 0.22, Math.min(w, h) * 0.05, 0, Math.PI * 2);
      ctx.fill();

      // Snow hill
      ctx.fillStyle = '#d7e3f4';
      ctx.beginPath();
      ctx.moveTo(0, h * 0.72);
      ctx.quadraticCurveTo(w * 0.5, h * 0.62, w, h * 0.74);
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      ctx.fill();

      // Snowflakes
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      const count = this.snowLevel === 'heavy' ? 220 : this.snowLevel === 'gentle' ? 70 : 130;
      for (let i = 0; i < count; i++) {
        const s = this.snow[i];
        const px = ((s.x + 16) / 32) * w;
        const py = (1 - s.y / 16) * h;
        ctx.beginPath();
        ctx.arc(px, py, s.size * 0.7, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    getStats() {
      return {
        webgl: !!this.gl,
        fps: this.fps,
        triangles: this.world ? Math.round(this.world.mesh.indexCount / 3) : 0,
        active: this.active,
        lightMode: this.lightMode,
        snowLevel: this.snowLevel,
        aurora: this.auroraEnabled,
        autoOrbit: this.autoOrbit,
        musicPlaying: this.music.playing,
      };
    }
  }

  let engine = null;

  window.ChristmasNight3D = {
    mount(canvasId, containerId) {
      if (engine) return engine;
      const canvas = document.getElementById(canvasId);
      const container = document.getElementById(containerId);
      if (!canvas || !container) return null;
      engine = new ChristmasNightEngine(canvas, container);
      return engine;
    },
    setActive(on) {
      if (engine) engine.setActive(on);
    },
    setCameraPreset(name) {
      if (engine) engine.setCameraPreset(name);
    },
    setLightMode(mode) {
      if (engine) engine.setLightMode(mode);
    },
    setSnowLevel(level) {
      if (engine) engine.setSnowLevel(level);
    },
    setAurora(on) {
      if (engine) engine.setAurora(on);
    },
    setAutoOrbit(on) {
      if (engine) engine.setAutoOrbit(on);
    },
    triggerShootingStar() {
      if (engine) engine.triggerShootingStar();
    },
    toggleMusic() {
      return engine ? engine.toggleMusic() : false;
    },
    getStats() {
      return engine ? engine.getStats() : null;
    },
  };
})();
