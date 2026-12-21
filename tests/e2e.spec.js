// 持倉監控平台 E2E 功能測試（JavaScript，Playwright + Chromium）。
//
// 不依賴即時市場價格：所有 /api/fx、/api/quotes、/api/history 都在 tests/helpers.js
// 以固定假資料攔截（AAPL 固定 200 美元、匯率固定、走勢 60 筆固定收盤價）。
// 測試只斷言畫面行為：列表出現、徽章出現、localStorage 寫入、彈窗流程。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  blankState,
  makeStock,
  gotoApp,
  goToTab,
  addStockViaUI,
  stockRow,
  readState,
  readRawConfig,
  trackPageErrors,
  todayISODate,
  CFG_KEY,
} from './helpers.js';

const fixturePath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'sample-import.json',
);

test('1. 儀表板載入：無未捕捉 JS 錯誤，總淨資產與持股列表出現', async ({ page }) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState({ stocks: [makeStock()] }) });

  await expect(page).toHaveTitle(/個人資產總帳/);

  await goToTab(page, 'overview');
  await expect(page.locator('#kpi-total-networth')).toBeVisible();
  await expect(page.locator('#kpi-total-networth')).toContainText('NT$');

  await goToTab(page, 'stocks');
  await expect(page.locator('#stocks-tbody')).toBeVisible();
  await expect(page.locator('#stocks-tbody')).toContainText('AAPL');

  expect(errors).toEqual([]);
});

test('2. 新增持股：走 UI 新增 US:AAPL，儲存後列表出現、寫入 localStorage，重整後還在', async ({
  page,
}) => {
  await gotoApp(page, { seed: blankState() });

  await addStockViaUI(page, {
    symbol: 'AAPL',
    name: 'Apple',
    market: 'US',
    currency: 'USD',
    shares: 10,
    avgCost: 180,
    currentPrice: 200,
  });

  const state = await readState(page);
  expect(state.stocks.some((s) => s.symbol === 'AAPL' && s.market === 'US')).toBe(true);

  await page.reload();
  await goToTab(page, 'stocks');
  await expect(page.locator('#stocks-tbody')).toContainText('AAPL');

  const stateAfterReload = await readState(page);
  expect(stateAfterReload.stocks.some((s) => s.symbol === 'AAPL')).toBe(true);
});

test('3. 提醒設定：設定買進／停損／停利價，重整後還在；現價觸及買進價時出現徽章與事件', async ({
  page,
}) => {
  await gotoApp(page, { seed: blankState() });
  await addStockViaUI(page, {
    symbol: 'AAPL',
    name: 'Apple',
    market: 'US',
    currency: 'USD',
    shares: 10,
    avgCost: 180,
    currentPrice: 200,
  });

  // 買進價 210 高於 mock 現價 200（買進條件：現價 ≤ 買進價），停損 190，停利 250
  // 芒格式預設不用價格停損：要填停損價需先勾「另設硬性停損價」，停損輸入框才會顯示
  await stockRow(page, 'AAPL').locator('button[data-action="edit-stock"]').click();
  await expect(page.locator('#modal-title')).toHaveText('編輯股票持倉');
  const form = page.locator('#modal-form');
  await expect(page.locator('#stock-stop-wrap')).toBeHidden();
  await form.locator('#stock-hard-stop-toggle').check();
  await expect(page.locator('#stock-stop-wrap')).toBeVisible();
  await form.locator('input[name="buyPrice"]').fill('210');
  await form.locator('input[name="stopPrice"]').fill('190');
  await form.locator('input[name="takeProfitPrice"]').fill('250');
  await form.locator('button[type="submit"]').click();

  // 觸發一次報價更新（mock 回固定價 200），確認只產生一筆事件、不重複
  await page.locator('#btn-refresh-prices').click();
  const row = stockRow(page, 'AAPL');
  await expect(row).toContainText('買進價到');
  await expect(row).toContainText('提醒 買 210.00 · 停 190.00 · 利 250.00');
  await expect(page.locator('#alert-events-list')).toContainText('買進價到');
  await expect(page.locator('#alert-events-list')).toContainText('AAPL');
  await expect(page.locator('#alert-events-count')).toHaveText('1 則');

  const state = await readState(page);
  const aapl = state.stocks.find((s) => s.symbol === 'AAPL');
  expect(aapl.buyPrice).toBe(210);
  expect(aapl.stopPrice).toBe(190);
  expect(aapl.takeProfitPrice).toBe(250);
  expect(state.alertEvents).toHaveLength(1);
  expect(state.alertEvents[0].type).toBe('buy');

  // 重整後設定、徽章與事件都還在，且不會重複產生事件
  await page.reload();
  await goToTab(page, 'stocks');
  await expect(stockRow(page, 'AAPL')).toContainText('買進價到');
  await expect(page.locator('#alert-events-count')).toHaveText('1 則');
  const stateAfterReload = await readState(page);
  expect(stateAfterReload.stocks.find((s) => s.symbol === 'AAPL').buyPrice).toBe(210);
  expect(stateAfterReload.alertEvents).toHaveLength(1);
});

test('4. 走勢圖：有提醒價的持股，圖表渲染且包含三條提醒線', async ({ page }) => {
  await gotoApp(page, {
    seed: blankState({
      stocks: [makeStock({ buyPrice: 210, stopPrice: 190, takeProfitPrice: 250 })],
    }),
  });
  await goToTab(page, 'stocks');

  await stockRow(page, 'AAPL').locator('button[data-action="chart-stock"]').click();
  await expect(page.locator('#stock-chart-modal')).toBeVisible();
  const canvas = page.locator('#stock-chart-canvas');
  await expect(canvas).toBeVisible();

  // 等圖表實例建立（mock 的 /api/history 回 60 筆收盤價）
  await page.waitForFunction(() => window.__stockChartDetail, null, { timeout: 15000 });
  const size = await canvas.evaluate((el) => ({ w: el.width, h: el.height }));
  expect(size.w).toBeGreaterThan(0);
  expect(size.h).toBeGreaterThan(0);

  // 畫面上的提醒價副標題
  await expect(page.locator('#stock-chart-sub')).toContainText('買進 210.00');
  await expect(page.locator('#stock-chart-sub')).toContainText('停損 190.00');
  await expect(page.locator('#stock-chart-sub')).toContainText('停利 250.00');

  // 圖表設定本身：三條提醒線資料集（虛線）與包含三條線的 Y 軸範圍
  const chartInfo = await page.evaluate(() => {
    const c = window.__stockChartDetail;
    return {
      labels: c.data.datasets.map((d) => d.label),
      dashedLabels: c.data.datasets.filter((d) => d.borderDash).map((d) => d.label),
      yMin: c.options.scales.y.min,
      yMax: c.options.scales.y.max,
    };
  });
  expect(chartInfo.labels).toContain('買進 210.00');
  expect(chartInfo.labels).toContain('停損 190.00');
  expect(chartInfo.labels).toContain('停利 250.00');
  expect(chartInfo.dashedLabels).toHaveLength(3);
  expect(chartInfo.yMin).toBeLessThanOrEqual(190);
  expect(chartInfo.yMax).toBeGreaterThanOrEqual(250);

  await page.locator('#btn-close-stock-chart').click();
  await expect(page.locator('#stock-chart-modal')).toBeHidden();
});

test('5. 報價透明：持股列顯示報價來源與最後收盤日期', async ({ page }) => {
  await gotoApp(page, { seed: blankState({ stocks: [makeStock()] }) });
  await goToTab(page, 'stocks');

  await page.locator('#btn-refresh-prices').click();
  const row = stockRow(page, 'AAPL');
  await expect(row).toContainText('Yahoo');
  const mmdd = todayISODate().slice(5).replace('-', '/');
  await expect(row).toContainText(`收盤 ${mmdd}`);
  // 剛更新過，不應出現舊資料徽章
  await expect(row).not.toContainText('舊資料');
});

test('6. 匯入預覽：先預覽再寫入，取消不寫入、確認才寫入', async ({ page }) => {
  await gotoApp(page, {
    seed: blankState({
      stocks: [
        makeStock({
          id: 's-e2e-2330',
          symbol: '2330',
          name: '台積電',
          market: 'TW',
          currency: 'TWD',
          shares: 1000,
          avgCost: 900,
          currentPrice: 1000,
        }),
      ],
    }),
  });
  await goToTab(page, 'settings');

  // 先取消：資料不變
  await page.setInputFiles('#input-import-json', fixturePath);
  await expect(page.locator('#modal-title')).toHaveText('匯入 JSON 備份預覽');
  await expect(page.locator('#modal-fields')).toContainText('股票持倉');
  await expect(page.locator('#modal-fields')).toContainText('價格提醒事件');
  await page.locator('#btn-modal-cancel').click();
  await expect(page.locator('#form-modal')).toBeHidden();
  let state = await readState(page);
  expect(state.stocks.map((s) => s.symbol)).toEqual(['2330']);

  // 再確認：寫入備份內容（完整覆蓋對應項目）
  await page.setInputFiles('#input-import-json', fixturePath);
  await expect(page.locator('#modal-title')).toHaveText('匯入 JSON 備份預覽');
  await page.locator('#modal-form button[type="submit"]').click();
  await expect(page.locator('#form-modal')).toBeHidden();

  await goToTab(page, 'stocks');
  await expect(page.locator('#stocks-tbody')).toContainText('AAPL');
  await expect(page.locator('#stocks-tbody')).not.toContainText('2330');
  state = await readState(page);
  expect(state.stocks.map((s) => s.symbol)).toEqual(['AAPL']);
  expect(state.stocks[0].buyPrice).toBe(210);
});

test('7. 清空帳本：未輸入確認文字前按鈕停用，取消後資料還在', async ({ page }) => {
  await gotoApp(page, {
    seed: blankState({
      stocks: [
        makeStock({
          id: 's-e2e-2330',
          symbol: '2330',
          name: '台積電',
          market: 'TW',
          currency: 'TWD',
          shares: 1000,
          avgCost: 900,
          currentPrice: 1000,
        }),
      ],
    }),
  });
  await goToTab(page, 'settings');

  await page.locator('#btn-clear-blank').click();
  await expect(page.locator('#modal-title')).toHaveText('清空為空白帳本');
  const submit = page.locator('#modal-form button[type="submit"]');
  await expect(submit).toHaveText('確認清空');
  await expect(submit).toBeDisabled();

  await page.locator('#modal-form input[name="confirmText"]').fill('清空');
  await expect(submit).toBeEnabled();

  // 取消：資料還在
  await page.locator('#btn-modal-cancel').click();
  await expect(page.locator('#form-modal')).toBeHidden();
  let state = await readState(page);
  expect(state.stocks.map((s) => s.symbol)).toEqual(['2330']);

  // 真的清空：輸入確認文字後執行，資料歸零
  await page.locator('#btn-clear-blank').click();
  await page.locator('#modal-form input[name="confirmText"]').fill('清空');
  await page.locator('#modal-form button[type="submit"]').click();
  await expect(page.locator('#form-modal')).toBeHidden();
  state = await readState(page);
  expect(state.stocks).toEqual([]);
});

test('8. API Key 加密存放：設定 passphrase 後，localStorage 沒有 Key 明文', async ({
  page,
}) => {
  const fakeKey = 'sk-playwright-e2e-test-key-9f8e7d6c5b4a';
  const passphrase = 'playwright-test-passphrase';
  await gotoApp(page, { seed: blankState() });
  await goToTab(page, 'settings');

  // 加入一組測試 Key（此時還是明文存放）
  await page.locator('#cfg-ai-key').fill(fakeKey);
  await page.locator('#btn-save-ai-cfg').click();
  await expect(page.locator('#cfg-ai-key-list')).toContainText('Groq');

  // 設定加密密碼並遷移
  await page.locator('#cfg-ai-vault-banner button[data-vault-act="setup"]').click();
  await expect(page.locator('#modal-title')).toHaveText('設定金鑰加密密碼');
  await page.locator('#modal-form input[name="pw1"]').fill(passphrase);
  await page.locator('#modal-form input[name="pw2"]').fill(passphrase);
  await page.locator('#modal-form button[type="submit"]').click();
  await expect(page.locator('#cfg-ai-vault-banner')).toContainText('保險庫已解鎖');

  // localStorage 裡不得出現 Key 明文，只能看到 enc1. 密文
  const rawCfg = await readRawConfig(page);
  expect(rawCfg).not.toContain(fakeKey);
  expect(rawCfg).toContain('enc1.');
  await expect(page.locator('#cfg-ai-key-list')).toContainText('已加密存放');
});

test('9. 芒格式策略：IV=100、安全邊際 30 → 建議買進 70、停利 100；套用後儲存，圖表只畫兩條線、無停損線', async ({
  page,
}) => {
  await gotoApp(page, { seed: blankState() });
  await addStockViaUI(page, {
    symbol: 'AAPL',
    name: 'Apple',
    market: 'US',
    currency: 'USD',
    shares: 10,
    avgCost: 180,
    currentPrice: 90,
  });

  await stockRow(page, 'AAPL').locator('button[data-action="edit-stock"]').click();
  await expect(page.locator('#modal-title')).toHaveText('編輯股票持倉');
  const form = page.locator('#modal-form');
  // 策略預設為芒格式；芒格式面板顯示、停損輸入框預設隱藏
  await expect(form.locator('select[name="strategy"]')).toHaveValue('munger');
  await expect(page.locator('#stock-munger-panel')).toBeVisible();
  await expect(page.locator('#stock-stop-wrap')).toBeHidden();

  await form.locator('input[name="intrinsicValue"]').fill('100');
  await form.locator('input[name="marginOfSafety"]').fill('30');
  await expect(page.locator('#stock-munger-suggest-buy')).toHaveText('70.00');
  await expect(page.locator('#stock-munger-suggest-tp')).toHaveText('100.00');

  await page.locator('#btn-apply-munger-suggest').click();
  await expect(form.locator('input[name="buyPrice"]')).toHaveValue('70');
  await expect(form.locator('input[name="takeProfitPrice"]')).toHaveValue('100');

  await form.locator('input[name="sellConditions"][value="moat"]').check();
  await form.locator('input[name="sellConditions"][value="fcf"]').check();
  await form.locator('textarea[name="thesisNotes"]').fill('護城河是品牌與規模');
  await form.locator('button[type="submit"]').click();
  await expect(page.locator('#form-modal')).toBeHidden();

  // 儲存結果：停損價為空、策略與芒格式欄位齊全；列表顯示策略徽章與「停損：看基本面」
  const state = await readState(page);
  const aapl = state.stocks.find((s) => s.symbol === 'AAPL');
  expect(aapl.strategy).toBe('munger');
  expect(aapl.intrinsicValue).toBe(100);
  expect(aapl.marginOfSafety).toBe(30);
  expect(aapl.buyPrice).toBe(70);
  expect(aapl.takeProfitPrice).toBe(100);
  expect(aapl.stopPrice).toBe(0);
  expect(aapl.sellConditions).toEqual(['moat', 'fcf']);
  expect(aapl.thesisNotes).toBe('護城河是品牌與規模');
  const row = stockRow(page, 'AAPL');
  await expect(row).toContainText('芒格式');
  await expect(row).toContainText('停損：看基本面');
  await expect(row).toContainText('提醒 買 70.00 · 停損：看基本面 · 利 100.00');

  // 走勢圖：只畫買進＋停利兩條虛線，沒有停損線
  await row.locator('button[data-action="chart-stock"]').click();
  await expect(page.locator('#stock-chart-modal')).toBeVisible();
  await page.waitForFunction(() => window.__stockChartDetail, null, { timeout: 15000 });
  await expect(page.locator('#stock-chart-sub')).toContainText('買進 70.00');
  await expect(page.locator('#stock-chart-sub')).toContainText('停利 100.00');
  await expect(page.locator('#stock-chart-sub')).not.toContainText('停損');
  const chartInfo = await page.evaluate(() => {
    const c = window.__stockChartDetail;
    return {
      labels: c.data.datasets.map((d) => d.label),
      dashedLabels: c.data.datasets.filter((d) => d.borderDash).map((d) => d.label),
    };
  });
  expect(chartInfo.dashedLabels).toHaveLength(2);
  expect(chartInfo.labels).toContain('買進 70.00');
  expect(chartInfo.labels).toContain('停利 100.00');
  await page.locator('#btn-close-stock-chart').click();
});

test('10. 策略持久化：芒格式欄位重整後仍存在，編輯表單正確回填', async ({ page }) => {
  await gotoApp(page, {
    seed: blankState({
      stocks: [
        makeStock({
          strategy: 'munger',
          intrinsicValue: 100,
          marginOfSafety: 30,
          buyPrice: 70,
          takeProfitPrice: 100,
          stopPrice: 0,
          sellConditions: ['moat', 'debt'],
          thesisNotes: '護城河是品牌與規模',
          currentPrice: 90,
        }),
      ],
    }),
  });
  await goToTab(page, 'stocks');
  await expect(stockRow(page, 'AAPL')).toContainText('芒格式');
  await expect(stockRow(page, 'AAPL')).toContainText('停損：看基本面');

  await page.reload();
  await goToTab(page, 'stocks');
  const state = await readState(page);
  const aapl = state.stocks.find((s) => s.symbol === 'AAPL');
  expect(aapl.strategy).toBe('munger');
  expect(aapl.intrinsicValue).toBe(100);
  expect(aapl.marginOfSafety).toBe(30);
  expect(aapl.buyPrice).toBe(70);
  expect(aapl.takeProfitPrice).toBe(100);
  expect(aapl.stopPrice).toBe(0);
  expect(aapl.sellConditions).toEqual(['moat', 'debt']);
  expect(aapl.thesisNotes).toBe('護城河是品牌與規模');

  // 編輯表單回填：策略、IV、安全邊際、賣出條件、備註、停損隱藏、建議價重算
  await stockRow(page, 'AAPL').locator('button[data-action="edit-stock"]').click();
  const form = page.locator('#modal-form');
  await expect(form.locator('select[name="strategy"]')).toHaveValue('munger');
  await expect(form.locator('input[name="intrinsicValue"]')).toHaveValue('100');
  await expect(form.locator('input[name="marginOfSafety"]')).toHaveValue('30');
  await expect(form.locator('input[name="sellConditions"][value="moat"]')).toBeChecked();
  await expect(form.locator('input[name="sellConditions"][value="debt"]')).toBeChecked();
  await expect(form.locator('input[name="sellConditions"][value="fcf"]')).not.toBeChecked();
  await expect(form.locator('textarea[name="thesisNotes"]')).toHaveValue('護城河是品牌與規模');
  await expect(page.locator('#stock-stop-wrap')).toBeHidden();
  await expect(page.locator('#stock-munger-suggest-buy')).toHaveText('70.00');
  await expect(page.locator('#stock-munger-suggest-tp')).toHaveText('100.00');
});

test('11. 手機版排版：390×844 視窗下總覽、持股、現金頁無橫向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState({ stocks: [makeStock()] }) });

  const assertNoHorizontalOverflow = async () => {
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);
  };

  await goToTab(page, 'overview');
  await assertNoHorizontalOverflow();
  await page.screenshot({ path: 'test-results/mobile-overview.png' });

  await goToTab(page, 'stocks');
  await assertNoHorizontalOverflow();
  await page.screenshot({ path: 'test-results/mobile-stocks.png' });

  await goToTab(page, 'cash');
  await assertNoHorizontalOverflow();
  await page.screenshot({ path: 'test-results/mobile-cash.png' });

  expect(errors).toEqual([]);
});

// 1x1 白色 PNG（照片上傳測試共用），避免測試依賴外部圖片檔
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('12. 照片上傳：AI 助理點 label 會開出檔案選擇器，選檔後縮圖出現', async ({ page }) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState() });

  // 注意：fixture 必須用純 ASCII 路徑。本機沙箱的 Chromium（headless shell）
  // 經 CDP 讀取中文檔名會靜默失敗（setFiles 不報錯、input 拿不到檔案、無 change 事件），
  // 而 test.info().outputPath 會帶中文測試標題，所以改寫到 os.tmpdir()。
  const pngPath = path.join(os.tmpdir(), 'wealth-ledger-tiny-12.png');
  fs.writeFileSync(pngPath, Buffer.from(TINY_PNG_BASE64, 'base64'));

  await page.locator('#btn-ai-copilot-fab').click();
  await expect(page.locator('#ai-copilot-drawer')).toBeVisible();
  await page.locator('#btn-ai-copilot-plus').click();
  await expect(page.locator('#ai-copilot-plus-menu')).toBeVisible();

  // 關鍵斷言：點包著 file input 的 label 必須開出檔案選擇器
  //（舊版 input 用 display:none，Chrome 點 label 完全沒反應）
  const [fileChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('#ai-copilot-plus-menu label:has(#ai-copilot-file)').click(),
  ]);
  await fileChooser.setFiles(pngPath);
  await expect(page.locator('#ai-copilot-thumbs img')).toBeVisible();
  expect(errors).toEqual([]);
});

test('13. 照片上傳：搬家、拍照批次、記帳照片三處點 label 都會開出檔案選擇器', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState() });

  // 同 test 12：fixture 用純 ASCII 路徑（中文 outputPath 會讓瀏覽器讀檔靜默失敗）
  const pngPath = path.join(os.tmpdir(), 'wealth-ledger-tiny-13.png');
  fs.writeFileSync(pngPath, Buffer.from(TINY_PNG_BASE64, 'base64'));
  const pickFile = async (labelSelector) => {
    const [fc] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator(labelSelector).click(),
    ]);
    await fc.setFiles(pngPath);
  };

  // 搬家頁：選擇圖片（image 子面板預設隱藏，須先點「2. 截圖／照片」切換鈕；真實使用者也是這樣操作）
  await goToTab(page, 'migrate');
  await page.locator('button[data-migrate-src="image"]').click();
  await expect(page.locator('#migrate-pane-image')).toBeVisible();
  await pickFile('label:has(#migrate-img-input)');

  // 支出頁：拍照批次記帳（彈窗）
  await goToTab(page, 'expenses');
  await page.locator('#btn-photo-batch-expense').click();
  await expect(page.locator('#modal-title')).toContainText('拍照批次');
  await pickFile('label:has(#qpb-file-input)');
  await expect(page.locator('#qpb-thumbs img')).toBeVisible();
  await page.locator('#btn-modal-cancel').click();
  await expect(page.locator('#form-modal')).toBeHidden();

  // 記帳照片：新增隨機支出彈窗內的拍照／選圖
  await page.locator('#btn-add-random-exp').click();
  await expect(page.locator('#modal-title')).toHaveText('新增隨機支出');
  await pickFile('#form-modal label:has(#modal-photo-ai-input)');
  // 選檔後會嘗試 AI 辨識（無 Key 會失敗並顯示提示），只斷言狀態有變化、無 JS 錯誤
  await expect(page.locator('#modal-photo-ai-status')).not.toHaveText(
    '支援拍發票、收據、帳單或貼上截圖，自動填入下方欄位',
    { timeout: 15000 },
  );
  expect(errors).toEqual([]);
});

test('14. 加密入口常駐：0 組 Key 也能先設加密密碼，設好後新增的 Key 自動加密', async ({
  page,
}) => {
  await gotoApp(page, { seed: blankState() });
  await goToTab(page, 'settings');

  // 0 組 Key 時加密橫幅仍顯示、可設定密碼（舊版直接隱藏，整頁找不到入口）
  const banner = page.locator('#cfg-ai-vault-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('尚未設定加密密碼');
  await banner.locator('button[data-vault-act="setup"]').click();
  await expect(page.locator('#modal-title')).toHaveText('設定金鑰加密密碼');
  await page.locator('#modal-form input[name="pw1"]').fill('playwright-test-passphrase');
  await page.locator('#modal-form input[name="pw2"]').fill('playwright-test-passphrase');
  await page.locator('#modal-form button[type="submit"]').click();
  await expect(banner).toContainText('保險庫已就緒');

  // 先設密碼再輸 Key：新增的 Key 應自動加密存放，localStorage 沒有明文
  await page.locator('#cfg-ai-key').fill('sk-playwright-e2e-test-key-9f8e7d6c5b4a');
  await page.locator('#btn-save-ai-cfg').click();
  await expect(page.locator('#cfg-ai-key-list')).toContainText('已加密存放');
  const rawCfg = await readRawConfig(page);
  expect(rawCfg).not.toContain('sk-playwright-e2e-test-key-9f8e7d6c5b4a');
  expect(rawCfg).toContain('enc1.');
});

test('15. 雲端同步預設不勾：未設定過的使用者預設不勾選，明確勾選後才持久化', async ({
  page,
}) => {
  await gotoApp(page, { seed: blankState() });
  await goToTab(page, 'settings');

  const syncChk = page.locator('#cfg-ai-sync-cloud');
  await expect(syncChk).not.toBeChecked();

  // 明確勾選後會寫入設定，重整後仍勾選（已明確的選擇要維持）
  await syncChk.check();
  await page.reload();
  await goToTab(page, 'settings');
  await expect(page.locator('#cfg-ai-sync-cloud')).toBeChecked();
});

test('16. 預設模型一致：無 Key 時助理預設走 Groq（與設定頁預設供應商一致），而非 Gemini', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState() });
  await goToTab(page, 'settings');
  await expect(page.locator('#cfg-ai-provider')).toHaveValue('groq');

  await page.locator('#btn-ai-copilot-fab').click();
  await expect(page.locator('#ai-copilot-drawer')).toBeVisible();
  await expect(page.locator('#ai-copilot-model-badge')).toHaveText('尚未設定 Key');

  // 無 Key 提問：worker 會直接回「尚未填寫 API Key」（不連外網），
  // 錯誤訊息應標示預設供應商 Groq，不應再出現 Gemini
  await page.locator('#ai-copilot-input').fill('我目前持有 0050 多少股？');
  await page.locator('#btn-ai-copilot-send').click();
  const messages = page.locator('#ai-copilot-messages');
  await expect(messages).toContainText('連線失敗：#1 Groq', { timeout: 15000 });
  await expect(messages).not.toContainText('Gemini');
  expect(errors).toEqual([]);
});

test('17. 總覽圖表：圓環圖例顯示百分比，淨值線以最近快照延伸、不只剩一個點', async ({
  page,
}) => {
  await gotoApp(page, {
    seed: blankState({
      stocks: [makeStock()],
      snapshots: [
        {
          id: 'snap-e2e-1',
          date: '2026-09-01',
          cashTWD: 1500000,
          stocksTWD: 1500000,
          investmentsTWD: 0,
          totalTWD: 3000000,
          note: '',
        },
        {
          id: 'snap-e2e-2',
          // 用今天的日期：總覽圖會以「今天」的即時總額覆寫沒有當日快照的區間，
          // 寫死過去日期會在隔天起固定失敗（2026-11-26 已驗證：末點變成即時總額 65000）
          date: todayISODate(),
          cashTWD: 2020498,
          stocksTWD: 1791935,
          investmentsTWD: 4800000,
          totalTWD: 3812433,
          note: '',
        },
      ],
    }),
  });
  await goToTab(page, 'overview');

  // 圓環圖例直接顯示百分比
  await page.waitForFunction(() => window.__allocationChartDetail, null, { timeout: 15000 });
  const legendTexts = await page.evaluate(() => {
    const c = window.__allocationChartDetail;
    return c.options.plugins.legend.labels.generateLabels(c).map((l) => l.text);
  });
  expect(legendTexts.some((t) => t.includes('%'))).toBe(true);
  expect(legendTexts.join(' ')).toContain('銀行與券商現金');
  expect(legendTexts.join(' ')).toContain('股票與黃金 ETF');

  // 淨值線：以最近快照向前延伸，區間內每個點都有值（舊版大多是 null、只剩一個點）
  await page.waitForFunction(() => window.__trendChartDetail, null, { timeout: 15000 });
  const nw = await page.evaluate(() => {
    const c = window.__trendChartDetail;
    const ds = c.data.datasets.find((d) => String(d.label || '').includes('總資產淨值'));
    return {
      label: ds.label,
      nulls: ds.data.filter((v) => v === null || v === undefined).length,
      total: ds.data.length,
      last: ds.data[ds.data.length - 1],
    };
  });
  expect(nw.label).toContain('最近快照');
  expect(nw.total).toBeGreaterThan(1);
  expect(nw.nulls).toBe(0);
  expect(nw.last).toBe(3812433);
});

test('18. 上傳入口同類修復：搬家 CSV／PDF、備份 JSON／Excel 四處點 label 都會開出檔案選擇器', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState() });

  // 這四處與照片上傳是同一個 bug（label 包 display:none 的 input，Chrome 點了沒反應），
  // 同批改為 sr-only；只斷言選擇器會開啟，不實際選檔（避免觸發匯入解析）。
  // 注意：每開一次選擇器都要用空清單關掉它，否則未處理的選擇器會擋住下一次開啟；
  // 四處 input 的 change handler 對空檔案清單都是 no-op，已在程式中確認。
  const openChooser = async (labelSelector) => {
    const [fc] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator(labelSelector).click(),
    ]);
    await fc.setFiles([]);
    return fc;
  };

  await goToTab(page, 'migrate');
  await openChooser('label:has(#migrate-file-input)');
  // PDF 子面板預設隱藏，須先點「3. PDF 電子對帳單」切換鈕；真實使用者也是這樣操作
  await page.locator('button[data-migrate-src="pdf"]').click();
  await expect(page.locator('#migrate-pane-pdf')).toBeVisible();
  await openChooser('label:has(#migrate-pdf-input)');

  await goToTab(page, 'settings');
  await openChooser('label:has(#input-import-json)');
  await openChooser('label:has(#input-import-xlsx)');
  expect(errors).toEqual([]);
});

test('19. 切換分頁：捲動位置回到最上方', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  // 種 30 檔持股讓持股頁夠長、可往下捲；視窗調矮一點，讓總覽頁也一定可捲，
  // 避免切換後 scrollY 因頁面不夠長而自然歸零、測試失去意義
  await page.setViewportSize({ width: 1280, height: 600 });
  const stocks = Array.from({ length: 30 }, (_, i) =>
    makeStock({ id: `s-e2e-scroll-${i}`, symbol: `SC${String(i).padStart(2, '0')}` }),
  );
  await gotoApp(page, { seed: blankState({ stocks }) });

  await goToTab(page, 'stocks');
  await expect(page.locator('#stocks-tbody tr')).toHaveCount(30);
  await page.evaluate(() => window.scrollTo(0, 500));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

  // 切換到總覽頁，捲動位置應回到頂部
  await goToTab(page, 'overview');
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  // 總覽頁本身可捲：若不可捲，上一行即使沒有修復也會是 0，測不到東西
  const overviewScrollable = await page.evaluate(
    () => document.documentElement.scrollHeight > window.innerHeight,
  );
  expect(overviewScrollable).toBe(true);
  expect(errors).toEqual([]);
});

test('20. NVIDIA / Kimi：選 NVIDIA 供應商、模型自動帶入 kimi-k3.1-pro，mock Key 加密存放無明文，mock /api/ai 回應顯示 ✓', async ({
  page,
}) => {
  const mockKey = 'nvapi-test-kimi-k3.1-pro-9f8e7d6c5b4a';
  const passphrase = 'playwright-test-passphrase';
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState() });
  await goToTab(page, 'settings');

  // 攔截單測發出的 /api/ai（helpers.js 的 mockApiRoutes 只攔 fx/quotes/history，不攔 /api/ai），
  // 記錄請求 JSON 並回固定成功回應
  let capturedAiRequest = null;
  await page.route('**/api/ai', async (route) => {
    capturedAiRequest = await route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        provider: 'nvidia',
        model: 'moonshotai/kimi-k3.1-pro',
        text: '{"status":"ok"}',
      }),
    });
  });

  // 選 NVIDIA 供應商：模型自動帶入預設、申請連結指向 NVIDIA Build
  await page.locator('#cfg-ai-provider').selectOption('nvidia');
  await expect(page.locator('#cfg-ai-model')).toHaveValue('moonshotai/kimi-k3.1-pro');
  await expect(page.locator('#cfg-ai-guide-link')).toHaveAttribute(
    'href',
    'https://build.nvidia.com/moonshotai/kimi-k3.1-pro',
  );

  // 加入一組 mock Key（此時還是明文存放）
  await page.locator('#cfg-ai-key').fill(mockKey);
  await page.locator('#btn-save-ai-cfg').click();
  await expect(page.locator('#cfg-ai-key-list')).toContainText('NVIDIA / Kimi');
  await expect(page.locator('#cfg-ai-key-list')).toContainText('📷 支援圖片');
  await expect(page.locator('#cfg-ai-key-list')).toContainText('moonshotai/kimi-k3.1-pro');

  // 設定加密密碼並遷移（流程同 test 8）
  await page.locator('#cfg-ai-vault-banner button[data-vault-act="setup"]').click();
  await expect(page.locator('#modal-title')).toHaveText('設定金鑰加密密碼');
  await page.locator('#modal-form input[name="pw1"]').fill(passphrase);
  await page.locator('#modal-form input[name="pw2"]').fill(passphrase);
  await page.locator('#modal-form button[type="submit"]').click();
  await expect(page.locator('#cfg-ai-vault-banner')).toContainText('保險庫已解鎖');

  // localStorage 裡不得出現 mock Key 明文，只能看到 enc1. 密文
  const rawCfg = await readRawConfig(page);
  expect(rawCfg).not.toContain(mockKey);
  expect(rawCfg).toContain('enc1.');

  // 單測該組 Key：mock /api/ai 回成功，列表顯示 ✓ 與模型名稱
  await page.locator('#cfg-ai-key-list button[data-aikey-act="test"]').click();
  await expect(page.locator('#cfg-ai-key-list')).toContainText('✓');
  await expect(page.locator('#cfg-ai-key-list')).toContainText('moonshotai/kimi-k3.1-pro');

  // 攔截到的請求確實走 nvidia 與 kimi-k3.1-pro
  expect(capturedAiRequest).not.toBeNull();
  expect(capturedAiRequest.provider).toBe('nvidia');
  expect(capturedAiRequest.model).toBe('moonshotai/kimi-k3.1-pro');
  expect(errors).toEqual([]);
});

test('21. 所在地：切到中國大陸後新增支出預設幣別 CNY；切回台灣變 TWD', async ({ page }) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, {
    seed: blankState({
      currentLocation: 'TW',
      cash: [
        { id: 'c-twd', bank: '國泰世華', currency: 'TWD', amount: 100000, kind: 'bank', isDefaultDebit: true, note: '' },
        { id: 'c-cny', bank: '中國工商', currency: 'CNY', amount: 50000, kind: 'bank', isDefaultDebit: true, note: '' },
      ],
    }),
  });

  // 台灣：新增支出預設 TWD + 國泰世華
  await goToTab(page, 'expenses');
  await page.locator('#btn-add-random-exp').click();
  await expect(page.locator('#modal-title')).toHaveText('新增隨機支出');
  const form = page.locator('#modal-form');
  await expect(form.locator('select[name="currency"]')).toHaveValue('TWD');
  await expect(form.locator('select[name="accountSelect"]')).toHaveValue('國泰世華');
  await page.locator('#btn-modal-cancel').click();
  await expect(page.locator('#form-modal')).toBeHidden();

  // 切到中國大陸：預設變 CNY + 中國工商
  await goToTab(page, 'settings');
  await page.locator('#cfg-location').selectOption('CN');
  await page.locator('#btn-save-location-cfg').click();
  await expect(page.locator('#cfg-location')).toHaveValue('CN');
  await goToTab(page, 'expenses');
  await page.locator('#btn-add-random-exp').click();
  await expect(form.locator('select[name="currency"]')).toHaveValue('CNY');
  await expect(form.locator('select[name="accountSelect"]')).toHaveValue('中國工商');
  await page.locator('#btn-modal-cancel').click();
  await expect(page.locator('#form-modal')).toBeHidden();

  // 切回台灣：預設回到 TWD，localStorage 也寫回 TW
  await goToTab(page, 'settings');
  await page.locator('#cfg-location').selectOption('TW');
  await page.locator('#btn-save-location-cfg').click();
  const state = await readState(page);
  expect(state.currentLocation).toBe('TW');
  await goToTab(page, 'expenses');
  await page.locator('#btn-add-random-exp').click();
  await expect(form.locator('select[name="currency"]')).toHaveValue('TWD');
  expect(errors).toEqual([]);
});

test('22. 手頭現金：支出執行扣款後，現金錢包餘額正確減少，現金卡同步更新', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, {
    seed: blankState({
      currentLocation: 'TW',
      cash: [
        { id: 'c-wallet', bank: '台灣現金', currency: 'TWD', amount: 10000, kind: 'cash', isDefaultDebit: false, note: '' },
        { id: 'c-bank', bank: '國泰世華', currency: 'TWD', amount: 500000, kind: 'bank', isDefaultDebit: true, note: '' },
      ],
      randomExpenses: [
        { id: 'rexp-e2e-1', date: todayISODate(), category: '餐飲美食', title: '午餐', currency: 'TWD', amount: 350, account: '台灣現金', deductStatus: 'unpaid', note: '' },
      ],
    }),
  });

  await goToTab(page, 'expenses');
  await page.locator('button[data-action="pay-random-exp"][data-id="rexp-e2e-1"]').click();

  let state = await readState(page);
  expect(state.cash.find((c) => c.id === 'c-wallet').amount).toBe(9650);
  expect(state.cash.find((c) => c.id === 'c-bank').amount).toBe(500000);
  expect(state.randomExpenses.find((r) => r.id === 'rexp-e2e-1').deductStatus).toBe('paid');

  // 總覽現金卡：餘額 9,650、本月現金支出 350、剩餘現金 9,650（已無未扣款）
  await goToTab(page, 'overview');
  await expect(page.locator('#cashcard-balance')).toContainText('9,650');
  await expect(page.locator('#cashcard-spent')).toContainText('350');
  await expect(page.locator('#cashcard-remaining')).toContainText('9,650');
  expect(errors).toEqual([]);
});

test('23. 提領現金：銀行搬到現金錢包，兩邊餘額正確且不產生支出紀錄', async ({ page }) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, {
    seed: blankState({
      currentLocation: 'TW',
      cash: [
        { id: 'c-bank', bank: '國泰世華', currency: 'TWD', amount: 500000, kind: 'bank', isDefaultDebit: true, note: '' },
        { id: 'c-wallet', bank: '台灣現金', currency: 'TWD', amount: 2000, kind: 'cash', isDefaultDebit: false, note: '' },
      ],
    }),
  });

  await goToTab(page, 'cash');
  await page.locator('#btn-cash-withdraw').click();
  await expect(page.locator('#modal-title')).toHaveText('提領現金');
  const form = page.locator('#modal-form');
  // 轉出預設為銀行、轉入預設為現金錢包
  await expect(form.locator('select[name="fromId"]')).toHaveValue('c-bank');
  await expect(form.locator('select[name="toId"]')).toHaveValue('c-wallet');
  await form.locator('input[name="outAmount"]').fill('20000');
  await form.locator('button[type="submit"]').click();
  await expect(page.locator('#form-modal')).toBeHidden();

  const state = await readState(page);
  expect(state.cash.find((c) => c.id === 'c-bank').amount).toBe(480000);
  expect(state.cash.find((c) => c.id === 'c-wallet').amount).toBe(22000);
  // 搬錢不是支出：不產生隨機支出紀錄
  expect(state.randomExpenses).toEqual([]);
  // 流水有轉帳紀錄，但金額為 0（不計入收支）
  const trf = state.ledger.find((l) => l.type === '帳戶轉帳');
  expect(trf).toBeTruthy();
  expect(trf.amountTWD).toBe(0);
  expect(trf.title).toContain('提領現金');
  expect(errors).toEqual([]);
});

test('24. 舊資料相容：無 kind 欄位的現金帳戶載入後視為銀行，不報錯', async ({ page }) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, {
    // 故意不給 currentLocation / cashLowThreshold / kind，模擬舊備份
    seed: blankState({
      cash: [
        { id: 'c-old', bank: '中國工商', currency: 'CNY', amount: 10000, isDefaultDebit: true, note: '' },
      ],
    }),
  });

  // 畫面：所在地預設台灣、現金列無手頭現金徽章、現金卡提示尚未建立錢包
  await goToTab(page, 'settings');
  await expect(page.locator('#cfg-location')).toHaveValue('TW');
  await expect(page.locator('#cfg-cash-low-threshold')).toHaveValue('5000');
  await goToTab(page, 'cash');
  await expect(page.locator('#cash-tbody')).toContainText('中國工商');
  await expect(page.locator('#cash-tbody')).not.toContainText('手頭現金');
  await goToTab(page, 'overview');
  await expect(page.locator('#cashcard-note')).toContainText('尚未建立');

  // 觸發一次儲存後，localStorage 也補上預設值（舊帳戶 kind 為 bank）
  await goToTab(page, 'settings');
  await page.locator('#cfg-location').selectOption('CN');
  await page.locator('#btn-save-location-cfg').click();
  const state = await readState(page);
  expect(state.currentLocation).toBe('CN');
  expect(state.cashLowThreshold).toBe(5000);
  expect(state.cash[0].kind).toBe('bank');
  expect(errors).toEqual([]);
});

test('25. 保險庫上鎖時加入新 Key 不需密碼：新 Key 明文存放，呼叫時 failover 跳過上鎖的加密 Key', async ({ page }) => {
  const encKeyValue = 'enc1.dGVzdHNhbHQ.dGVzdGl2.dGVzdGNpcGhlcg';
  const newKey = 'gsk-playwright-new-key-1234567890abcdef';
  const errors = trackPageErrors(page);

  // seed：1 組已加密 Key（mock enc1. 值）；全新分頁、未輸密碼，保險庫預設上鎖
  await gotoApp(page, { seed: blankState() });
  await page.evaluate(
    ({ cfgKey, encEntryJson }) => {
      let cfg = {};
      try {
        cfg = JSON.parse(localStorage.getItem(cfgKey) || '{}');
      } catch (e) {
        cfg = {};
      }
      cfg.aiKeys = [JSON.parse(encEntryJson)];
      localStorage.setItem(cfgKey, JSON.stringify(cfg));
    },
    {
      cfgKey: CFG_KEY,
      encEntryJson: JSON.stringify({
        id: 'aikey-e2e-locked',
        label: 'Groq #1',
        provider: 'groq',
        model: 'qwen/qwen3.8-27b',
        apiKey: encKeyValue,
        baseUrl: '',
        enabled: true,
        _updatedAt: Date.now(),
      }),
    },
  );
  await page.reload();
  await page.locator('.tab-btn[data-tab="overview"]').waitFor({ state: 'visible' });

  // 攔截 /api/ai（同 test 20），記錄請求 JSON
  let capturedAiRequest = null;
  await page.route('**/api/ai', async (route) => {
    capturedAiRequest = await route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        provider: 'groq',
        model: 'qwen/qwen3.8-27b',
        text: '{"status":"ok"}',
      }),
    });
  });

  await goToTab(page, 'settings');
  // 保險庫上鎖、舊 Key 顯示已加密存放
  const banner = page.locator('#cfg-ai-vault-banner');
  await expect(banner).toContainText('保險庫已上鎖');
  await expect(page.locator('#cfg-ai-key-list')).toContainText('已加密存放');

  // 不輸任何密碼，直接新增一組新 Key：必須成功加入輪替清單（舊版會跳提示並 return）
  await page.locator('#cfg-ai-key').fill(newKey);
  await page.locator('#btn-save-ai-cfg').click();
  await expect(page.locator('#cfg-ai-key-list')).toContainText('Groq #2');
  await expect(page.locator('#cfg-ai-key-list')).toContainText('gsk-••••cdef');

  // 沒有輸入密碼、保險庫也沒有被解鎖：橫幅改為明文 Key 的「建議加密」提示，
  // 而非「保險庫已解鎖」；新 Key 以明文存入，舊的加密 Key 保持 enc1. 密文
  await expect(banner).toContainText('偵測到 1 組未加密 API Key');
  await expect(banner).not.toContainText('保險庫已解鎖');
  const rawCfg = await readRawConfig(page);
  expect(rawCfg).toContain(newKey);
  expect(rawCfg).toContain('enc1.');

  // 走 AI 助理提問（池子呼叫）：上鎖的加密 Key 解密失敗被 failover 跳過，
  // 實際打出去的請求用的是新 Key
  await page.locator('#btn-ai-copilot-fab').click();
  await expect(page.locator('#ai-copilot-drawer')).toBeVisible();
  await page.locator('#ai-copilot-input').fill('我目前持有 0050 多少股？');
  await page.locator('#btn-ai-copilot-send').click();
  await expect.poll(() => capturedAiRequest, { timeout: 15000 }).not.toBeNull();
  expect(capturedAiRequest.provider).toBe('groq');
  expect(capturedAiRequest.apiKey).toBe(newKey);
  await expect(page.locator('#ai-copilot-messages')).not.toContainText('皆失敗');
  expect(errors).toEqual([]);
});

test('27. 拍照批次同一批次固定用同一組 Key：2 張照片的兩次 /api/ai 都走首選 Key，不會各用不同模型', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState() });

  // 放兩組 mock Key（不同供應商／模型），批次應固定走其中首選那組
  await page.evaluate(
    ({ cfgKey, entriesJson }) => {
      let cfg = {};
      try {
        cfg = JSON.parse(localStorage.getItem(cfgKey) || '{}');
      } catch (e) {
        cfg = {};
      }
      cfg.aiKeys = JSON.parse(entriesJson);
      localStorage.setItem(cfgKey, JSON.stringify(cfg));
    },
    {
      cfgKey: CFG_KEY,
      entriesJson: JSON.stringify([
        { id: 'aikey-e2e-pin-1', label: 'Groq #1', provider: 'groq', model: 'llama-3.3-70b-versatile', apiKey: 'gsk-playwright-mock-key-pin-1', baseUrl: '', enabled: true, _updatedAt: Date.now() },
        { id: 'aikey-e2e-pin-2', label: 'Mistral #2', provider: 'mistral', model: 'mistral-medium-latest', apiKey: 'mistral-playwright-mock-key-pin-2', baseUrl: '', enabled: true, _updatedAt: Date.now() },
      ]),
    },
  );
  await page.reload();
  await page.locator('.tab-btn[data-tab="overview"]').waitFor({ state: 'visible' });

  // 兩次 /api/ai 都回 1 筆不同明細，記錄每次請求走的供應商／模型
  const seenRequests = [];
  await page.route('**/api/ai', async (route) => {
    const body = await route.request().postDataJSON();
    seenRequests.push(body);
    const n = seenRequests.length;
    const item = n === 1
      ? { date: '2026-12-07', time: '', category: '餐飲美食', title: '蘋果', amount: 10.16, currency: 'CNY', account: '', note: '', confidence: 95 }
      : { date: '2026-12-07', time: '', category: '餐飲美食', title: '雞蛋', amount: 20.06, currency: 'CNY', account: '', note: '', confidence: 95 };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        provider: body.provider,
        model: body.model,
        text: JSON.stringify({ expenses: [item], order: null }),
      }),
    });
  });

  // 同 test 12：fixture 用純 ASCII 路徑
  const pngPath = path.join(os.tmpdir(), 'wealth-ledger-tiny-27.png');
  fs.writeFileSync(pngPath, Buffer.from(TINY_PNG_BASE64, 'base64'));

  await goToTab(page, 'expenses');
  await page.locator('#btn-photo-batch-expense').click();
  await expect(page.locator('#modal-title')).toContainText('拍照批次');
  const pickFile = async () => {
    const [fc] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('label:has(#qpb-file-input)').click(),
    ]);
    await fc.setFiles(pngPath);
  };
  await pickFile();
  await pickFile();
  await page.locator('#btn-qpb-run-ai').click();
  const rows = page.locator('#qpb-list-body > div');
  await expect(rows).toHaveCount(2);

  // 兩次逐張辨識都走同一組（首選 Groq #1），不是一張一個模型；
  // 多張批次還會多一次純文字二次整理（不帶圖），一樣走同一組 Key
  const imageRequests = seenRequests.filter((b) => Array.isArray(b.attachments) && b.attachments.length > 0);
  expect(imageRequests).toHaveLength(2);
  expect(imageRequests[0].provider).toBe('groq');
  expect(imageRequests[1].provider).toBe('groq');
  expect(imageRequests[0].model).toBe(imageRequests[1].model);
  expect(seenRequests).toHaveLength(3);
  expect(seenRequests[2].provider).toBe('groq');
  expect(seenRequests[2].attachments || []).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('28. 拍照批次二次整理：2 張照片逐張辨識後，純文字再分析一次去重、統一店名與實付合計，合併直接取 190.97', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState() });

  await page.evaluate(
    ({ cfgKey, entriesJson }) => {
      let cfg = {};
      try {
        cfg = JSON.parse(localStorage.getItem(cfgKey) || '{}');
      } catch (e) {
        cfg = {};
      }
      cfg.aiKeys = JSON.parse(entriesJson);
      localStorage.setItem(cfgKey, JSON.stringify(cfg));
    },
    {
      cfgKey: CFG_KEY,
      entriesJson: JSON.stringify([
        { id: 'aikey-e2e-pin-1', label: 'Groq #1', provider: 'groq', model: 'llama-3.3-70b-versatile', apiKey: 'gsk-playwright-mock-key-pin-1', baseUrl: '', enabled: true, _updatedAt: Date.now() },
        { id: 'aikey-e2e-pin-2', label: 'Mistral #2', provider: 'mistral', model: 'mistral-medium-latest', apiKey: 'mistral-playwright-mock-key-pin-2', baseUrl: '', enabled: true, _updatedAt: Date.now() },
      ]),
    },
  );
  await page.reload();
  await page.locator('.tab-btn[data-tab="overview"]').waitFor({ state: 'visible' });

  // /api/ai 依「有沒有帶圖」分流：帶圖＝逐張辨識（按到達順序回兩組不同明細），
  // 不帶圖＝二次整理（從 prompt 的編號清單動態解析，不依賴兩張圖的到達順序）
  const seenRequests = [];
  await page.route('**/api/ai', async (route) => {
    const body = await route.request().postDataJSON();
    seenRequests.push(body);
    const hasImages = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (hasImages) {
      const n = seenRequests.filter((b) => Array.isArray(b.attachments) && b.attachments.length > 0).length;
      const items = n === 1
        ? [
            { date: '2026-12-07', time: '', category: '餐飲美食', title: '蘋果', amount: 10.16, currency: 'CNY', account: '', note: '', confidence: 95 },
            { date: '2026-12-07', time: '', category: '餐飲美食', title: '雞蛋', amount: 20.06, currency: 'CNY', account: '', note: '', confidence: 95 },
            { date: '2026-12-07', time: '', category: '餐飲美食', title: '有機小黃姜', amount: 11.28, currency: 'CNY', account: '', note: '', confidence: 95 },
          ]
        : [
            { date: '2026-12-07', time: '', category: '餐飲美食', title: '小黃姜', amount: 11.28, currency: 'CNY', account: '', note: '', confidence: 95 },
            { date: '2026-12-07', time: '', category: '餐飲美食', title: '藍莓', amount: 35.02, currency: 'CNY', account: '', note: '', confidence: 95 },
          ];
      const order = n === 1
        ? { store: '盒馬 幸福城店', orderTotal: null, currency: 'CNY' }
        : { store: '盒馬 幸福城店', orderTotal: 190.97, currency: 'CNY' };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, provider: body.provider, model: body.model, text: JSON.stringify({ expenses: items, order }) }),
      });
      return;
    }
    const promptText = String(body.prompt || '');
    const parsedLines = [...promptText.matchAll(/^(\d+)\. \[第 \d+ 張\] (.+?) ([\d.]+) (CNY|TWD|HKD|USD)/gm)].map((m) => ({ idx: Number(m[1]), title: m[2].trim(), amount: Number(m[3]) }));
    const dupIdx = [];
    for (let i = 0; i < parsedLines.length; i++) {
      for (let j = i + 1; j < parsedLines.length; j++) {
        if (parsedLines[i].amount === parsedLines[j].amount && (parsedLines[i].title.includes(parsedLines[j].title) || parsedLines[j].title.includes(parsedLines[i].title))) dupIdx.push(parsedLines[j].idx);
      }
    }
    const totals = [...promptText.matchAll(/該張實付合計：([\d.]+)/g)].map((m) => Number(m[1])).filter((v) => v > 0);
    const storeMatch = promptText.match(/該張店家：([^｜\n]+)/);
    const store = storeMatch ? storeMatch[1].trim() : '盒馬 幸福城店';
    const consolidation = {
      groups: [{ store, orderTotal: totals.length ? Math.max(...totals) : null, currency: 'CNY', indexes: parsedLines.map((l) => l.idx), note: '同一訂單' }],
      duplicates: dupIdx,
      summary: '二次整理：5 項 → 4 項，移除 1 筆重複（小黃姜）；確認同一訂單：盒馬 幸福城店，實付 190.97。',
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, provider: body.provider, model: body.model, text: JSON.stringify(consolidation) }),
    });
  });

  const pngPath = path.join(os.tmpdir(), 'wealth-ledger-tiny-28.png');
  fs.writeFileSync(pngPath, Buffer.from(TINY_PNG_BASE64, 'base64'));

  await goToTab(page, 'expenses');
  await page.locator('#btn-photo-batch-expense').click();
  await expect(page.locator('#modal-title')).toContainText('拍照批次');
  const pickFile = async () => {
    const [fc] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('label:has(#qpb-file-input)').click(),
    ]);
    await fc.setFiles(pngPath);
  };
  await pickFile();
  await pickFile();
  await page.locator('#btn-qpb-run-ai').click();
  const rows = page.locator('#qpb-list-body > div');
  await expect(rows).toHaveCount(5);
  // 二次整理共 3 次 /api/ai（2 張逐張辨識＋1 次純文字整理），整理走同一組 Key、不帶圖
  expect(seenRequests).toHaveLength(3);
  expect(seenRequests[2].provider).toBe('groq');
  expect(seenRequests[2].attachments || []).toHaveLength(0);
  // 整理摘要顯示在統計列；重複那列（小黃姜）被取消勾選，其餘 4 筆仍勾選
  await expect(page.locator('#qpb-batch-stats-bar')).toContainText('二次整理');
  await expect(page.locator('#qpb-batch-stats-bar')).toContainText('實付 190.97');
  const checkedBoxes = page.locator('#qpb-list-body input[data-qpb-field="checked"]:checked');
  await expect(checkedBoxes).toHaveCount(4);
  // 合併已勾選的 4 筆：店名與實付合計已統一，直接取 190.97；
  // 未勾選的重複列會留在清單裡（不提交），合併列附加在最後
  await page.locator('#btn-qpb-merge').click();
  await expect(rows).toHaveCount(2);
  const mergedRow = rows.last();
  const mergedAmount = await mergedRow.locator('input[data-qpb-field="amount"]').inputValue();
  expect(Number(mergedAmount)).toBe(190.97);
  const mergedTitle = await mergedRow.locator('input[data-qpb-field="title"]').inputValue();
  expect(mergedTitle).toBe('盒馬 幸福城店');
  await page.locator('#modal-form button[type="submit"]').click();
  const state = await readState(page);
  expect(state.randomExpenses).toHaveLength(1);
  expect(state.randomExpenses[0].amount).toBe(190.97);
  expect(state.randomExpenses[0].title).toBe('盒馬 幸福城店');
  expect(errors).toEqual([]);
});

test('26. 拍照批次「合併為一筆」：同一訂單辨識出的 3 筆明細，合併後只剩 1 筆、金額取實付合計', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState() });

  // 先放一組 mock API Key（否則辨識前會被擋下），再攔截 /api/ai 回固定辨識結果：
  // 同一張盒馬訂單的 3 件商品（明細合計 CNY 65.24）＋ order 實付合計 CNY 190.97
  await page.evaluate(
    ({ cfgKey, entryJson }) => {
      let cfg = {};
      try {
        cfg = JSON.parse(localStorage.getItem(cfgKey) || '{}');
      } catch (e) {
        cfg = {};
      }
      cfg.aiKeys = [JSON.parse(entryJson)];
      localStorage.setItem(cfgKey, JSON.stringify(cfg));
    },
    {
      cfgKey: CFG_KEY,
      entryJson: JSON.stringify({
        id: 'aikey-e2e-merge',
        label: 'Groq #1',
        provider: 'groq',
        model: 'llama-3.3-70b-versatile',
        apiKey: 'gsk-playwright-mock-key-merge',
        baseUrl: '',
        enabled: true,
        _updatedAt: Date.now(),
      }),
    },
  );
  await page.reload();
  await page.locator('.tab-btn[data-tab="overview"]').waitFor({ state: 'visible' });

  await page.route('**/api/ai', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        provider: 'groq',
        model: 'llama-3.3-70b-versatile',
        text: JSON.stringify({
          expenses: [
            { date: '2026-12-07', time: '', category: '餐飲美食', title: '蘋果', amount: 10.16, currency: 'CNY', account: '', note: '', confidence: 95 },
            { date: '2026-12-07', time: '', category: '餐飲美食', title: '雞蛋', amount: 20.06, currency: 'CNY', account: '', note: '', confidence: 95 },
            { date: '2026-12-07', time: '', category: '餐飲美食', title: '藍莓', amount: 35.02, currency: 'CNY', account: '', note: '', confidence: 95 },
          ],
          order: { store: '盒馬 幸福城店', orderTotal: 190.97, currency: 'CNY' },
        }),
      }),
    });
  });

  // 同 test 12：fixture 用純 ASCII 路徑
  const pngPath = path.join(os.tmpdir(), 'wealth-ledger-tiny-26.png');
  fs.writeFileSync(pngPath, Buffer.from(TINY_PNG_BASE64, 'base64'));

  await goToTab(page, 'expenses');
  await page.locator('#btn-photo-batch-expense').click();
  await expect(page.locator('#modal-title')).toContainText('拍照批次');
  const [fc] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('label:has(#qpb-file-input)').click(),
  ]);
  await fc.setFiles(pngPath);
  await page.locator('#btn-qpb-run-ai').click();
  const rows = page.locator('#qpb-list-body > div');
  await expect(rows).toHaveCount(3);

  // 3 筆全勾合併成 1 筆：金額取訂單實付合計 190.97（不是明細合計 65.24），標題取店名
  await page.locator('#btn-qpb-merge').click();
  await expect(rows).toHaveCount(1);
  await expect(
    page.locator('#qpb-list-body input[data-qpb-field="amount"]').first(),
  ).toHaveValue('190.97');
  await expect(
    page.locator('#qpb-list-body input[data-qpb-field="title"]').first(),
  ).toHaveValue('盒馬 幸福城店');
  await expect(
    page.locator('#qpb-list-body input[data-qpb-field="note"]').first(),
  ).toHaveValue(/明細合計 CNY 65\.24，金額取訂單實付合計 CNY 190\.97/);

  // 提交後只寫入 1 筆支出
  await page.locator('#modal-form button[type="submit"]').click();
  const state = await readState(page);
  expect(state.randomExpenses).toHaveLength(1);
  expect(state.randomExpenses[0].amount).toBe(190.97);
  expect(state.randomExpenses[0].title).toBe('盒馬 幸福城店');
  expect(errors).toEqual([]);
});

test('29. 實體投資當期收益：次別／說明參考上次往後推一期，不用入帳日期反推', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, {
    seed: blankState({
      investments: [
        { id: 'inv-e2e-1', name: '火鍋店 淡大店', principal: 500000, cycleMonths: 1, minRate: 3, maxRate: 5 },
        { id: 'inv-e2e-2', name: '肉品店', principal: 2000000, cycleMonths: 1, minRate: 3, maxRate: 4 },
      ],
      investmentLogs: [
        { id: 'ilog-e2e-1', investmentId: 'inv-e2e-1', investmentName: '火鍋店 淡大店', date: '2026-10-05', eventType: 'payout', stageLabel: '2026-09 分潤', amountTWD: 15000, account: '', applyMode: 'history_only', note: '' },
        { id: 'ilog-e2e-2', investmentId: 'inv-e2e-1', investmentName: '火鍋店 淡大店', date: '2026-11-05', eventType: 'payout', stageLabel: '2026-10 分潤', amountTWD: 15200, account: '', applyMode: 'history_only', note: '' },
      ],
    }),
  });

  await goToTab(page, 'investments');
  await page.locator('#btn-add-inv-log').click();
  await page.locator('#invlog-type').selectOption('payout');
  // 參考上次「2026-10 分潤」往後推一期
  await expect(page.locator('#invlog-stage')).toHaveValue('2026-11 分潤');
  // 改入帳日期到很遠的未來，次別不跟著日期變（舊邏輯會變成 2027-02 分潤）
  await page.locator('#invlog-date').fill('2027-03-15');
  await expect(page.locator('#invlog-stage')).toHaveValue('2026-11 分潤');
  // 切到沒有當期收益紀錄的專案：沒有上次可參考，退回用入帳日期推估
  await page.locator('#invlog-project').selectOption('inv-e2e-2');
  await expect(page.locator('#invlog-stage')).toHaveValue('2027-02 分潤');
  // 切回來又回到參考上次
  await page.locator('#invlog-project').selectOption('inv-e2e-1');
  await expect(page.locator('#invlog-stage')).toHaveValue('2026-11 分潤');

  await page.locator('#invlog-amount').fill('16000');
  await page.locator('#modal-form button[type="submit"]').click();
  const state = await readState(page);
  expect(state.investmentLogs).toHaveLength(3);
  const added = state.investmentLogs.find((l) => l.amountTWD === 16000);
  expect(added).toBeTruthy();
  expect(added.eventType).toBe('payout');
  expect(added.stageLabel).toBe('2026-11 分潤');
  expect(errors).toEqual([]);
});

test('30. 實體投資批次補登：當期收益次別逐列參考上次往後推，不用各列入帳日期反推', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, {
    seed: blankState({
      investments: [
        { id: 'inv-e2e-1', name: '火鍋店 淡大店', principal: 500000, cycleMonths: 1, minRate: 3, maxRate: 5 },
      ],
      investmentLogs: [
        { id: 'ilog-e2e-2', investmentId: 'inv-e2e-1', investmentName: '火鍋店 淡大店', date: '2026-11-05', eventType: 'payout', stageLabel: '2026-10 分潤', amountTWD: 15200, account: '', applyMode: 'history_only', note: '' },
      ],
    }),
  });

  await goToTab(page, 'investments');
  await page.locator('#btn-batch-inv-log').click();
  const rows = page.locator('#batch-inv-rows .batch-inv-row');
  await expect(rows).toHaveCount(3);
  // 起始列：投入、投入、當期收益；當期收益參考既有最後一筆「2026-10 分潤」往後推一期
  await expect(rows.nth(2).locator('.bi-stage')).toHaveValue('2026-11 分潤');
  // 加一列：參考上一列再往後推一期
  await page.locator('#btn-batch-inv-add-row').click();
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(3).locator('.bi-type')).toHaveValue('payout');
  await expect(rows.nth(3).locator('.bi-stage')).toHaveValue('2026-12 分潤');
  // 改該列入帳日期，次別不跟著日期變
  await rows.nth(3).locator('.bi-date').fill('2027-06-15');
  await expect(rows.nth(3).locator('.bi-stage')).toHaveValue('2026-12 分潤');
  expect(errors).toEqual([]);
});

test('31. 現金帳戶改預設扣款：上方幣別卡與新增支出預設帳戶立即跟著變（TWD 與 CNY）', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, {
    seed: blankState({
      currentLocation: 'TW',
      cash: [
        { id: 'cash-twd-1', bank: '國泰世華', currency: 'TWD', amount: 100000, kind: 'bank', isDefaultDebit: true, note: '' },
        { id: 'cash-twd-2', bank: '台新銀行', currency: 'TWD', amount: 50000, kind: 'bank', isDefaultDebit: false, note: '' },
        { id: 'cash-cny-1', bank: '招商銀行', currency: 'CNY', amount: 20000, kind: 'bank', isDefaultDebit: true, note: '' },
        { id: 'cash-cny-2', bank: '工商銀行', currency: 'CNY', amount: 10000, kind: 'bank', isDefaultDebit: false, note: '' },
      ],
    }),
  });

  await goToTab(page, 'cash');
  const pills = page.locator('#cash-currency-pills');
  await expect(pills).toContainText('⭐ 預設扣款：國泰世華');
  await expect(pills).toContainText('⭐ 預設扣款：招商銀行');

  // TWD：改設台新銀行為預設，上方幣別卡立即更新
  await page.locator('button[data-action="set-default-cash"][data-id="cash-twd-2"]').click();
  await expect(pills).toContainText('⭐ 預設扣款：台新銀行');
  await expect(pills).not.toContainText('⭐ 預設扣款：國泰世華');

  // 新增支出預設帳戶跟著變成台新銀行
  await goToTab(page, 'expenses');
  await page.locator('#btn-add-random-exp').click();
  await expect(page.locator('#modal-form select[name="accountSelect"]')).toHaveValue('台新銀行');
  await page.locator('#btn-modal-cancel').click();

  // CNY（所在地台灣）：改設工商銀行為預設，上方幣別卡也要立即更新
  await goToTab(page, 'cash');
  await page.locator('button[data-action="set-default-cash"][data-id="cash-cny-2"]').click();
  await expect(pills).toContainText('⭐ 預設扣款：工商銀行');
  await expect(pills).not.toContainText('⭐ 預設扣款：招商銀行');

  // 新增支出切到 CNY，預設帳戶是工商銀行
  await goToTab(page, 'expenses');
  await page.locator('#btn-add-random-exp').click();
  await page.locator('#modal-form select[name="currency"]').selectOption('CNY');
  await expect(page.locator('#modal-form select[name="accountSelect"]')).toHaveValue('工商銀行');
  expect(errors).toEqual([]);
});

test('32. AI 帶入編輯：扣款沿用上次選用、日期用圖片日期、取消/儲存都留在 AI 助理且狀態變已新增', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState() });
  await page.evaluate(() => {
    localStorage.setItem('wl_last_deduct_status', 'unpaid');
    localStorage.setItem('wealth_ai_copilot_hist_v1', JSON.stringify([
      {
        role: 'assistant',
        text: '辨識到 1 筆支出',
        actions: [{
          type: 'add_expense', _status: 'pending', date: '2026年12月5日',
          title: '盒馬鮮生', category: '餐飲美食', currency: 'CNY', amount: 88.5,
          account: '', deductNow: false, note: 'AI 助理帶入',
        }],
        meta: '',
      },
    ]));
  });
  await page.reload();
  await page.locator('#btn-ai-copilot-fab').click();
  await expect(page.locator('#ai-copilot-drawer')).toBeVisible();
  await page.locator('[data-copilot-edit]').click();
  // 表單疊在 AI 助理上方，抽屜不關閉
  await expect(page.locator('#form-modal')).toBeVisible();
  await expect(page.locator('#ai-copilot-drawer')).toBeVisible();
  // 扣款狀態沿用上次選用（未扣款），不是預設已扣款；日期用圖片日期
  await expect(page.locator('#modal-form select[name="deductStatus"]')).toHaveValue('unpaid');
  await expect(page.locator('#modal-form input[name="date"]')).toHaveValue('2026-12-05');
  // 取消後仍留在 AI 助理
  await page.locator('#btn-modal-cancel').click();
  await expect(page.locator('#form-modal')).toBeHidden();
  await expect(page.locator('#ai-copilot-drawer')).toBeVisible();
  // 再帶入編輯並儲存：仍留在 AI 助理，卡片狀態變已新增、不再有確認執行
  await page.locator('[data-copilot-edit]').click();
  await page.locator('#modal-form button[type="submit"]').click();
  await expect(page.locator('#form-modal')).toBeHidden();
  await expect(page.locator('#ai-copilot-drawer')).toBeVisible();
  await expect(page.locator('#ai-copilot-messages')).toContainText('已新增 ✓');
  await expect(page.locator('[data-copilot-run]')).toHaveCount(0);
  const state = await readState(page);
  const rec = state.randomExpenses.find((r) => r.title === '盒馬鮮生');
  expect(rec).toBeTruthy();
  expect(rec.date).toBe('2026-12-05');
  expect(rec.deductStatus).toBe('unpaid');
  expect(errors).toEqual([]);
});

test('33. AI 助理多圖合併：同一訂單 2 張截圖整合為 1 筆，實付 81.13 減稱重退差 1.06 淨支出 80.07、細節入備註', async ({ page }) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState() });
  await page.evaluate(
    ({ cfgKey, entriesJson }) => {
      let cfg = {};
      try { cfg = JSON.parse(localStorage.getItem(cfgKey) || '{}'); } catch (e) { cfg = {}; }
      cfg.aiKeys = JSON.parse(entriesJson);
      localStorage.setItem(cfgKey, JSON.stringify(cfg));
    },
    {
      cfgKey: CFG_KEY,
      entriesJson: JSON.stringify([
        { id: 'aikey-e2e-merge-1', label: 'Groq #1', provider: 'groq', model: 'llama-3.3-70b-versatile', apiKey: 'gsk-playwright-mock-key-merge-1', baseUrl: '', enabled: true, _updatedAt: Date.now() },
      ]),
    },
  );
  await page.reload();
  await page.locator('.tab-btn[data-tab="overview"]').waitFor({ state: 'visible' });

  // 帶 1 張圖＝逐張擷取（第二張故意回錯的實付 162.26）；帶 2 張圖＝合併對帳，回正確實付 81.13
  const seenRequests = [];
  await page.route('**/api/ai', async (route) => {
    const body = await route.request().postDataJSON();
    seenRequests.push(body);
    const attCount = Array.isArray(body.attachments) ? body.attachments.length : 0;
    let payload;
    if (attCount >= 2) {
      const idxs = [...String(body.prompt || '').matchAll(/^(\d+)\. \[第 \d+ 張\]/gm)].map((m) => Number(m[1]));
      payload = {
        groups: [{ store: '盒馬 幸福城店', orderTotal: 81.13, orderRefund: 1.06, currency: 'CNY', indexes: idxs, note: '同一訂單' }],
        duplicates: [],
        summary: '多圖合併：4 項明細整合為 1 筆支出，盒馬 幸福城店，實付 CNY 81.13，稱重退差已入帳 -1.06，淨支出 CNY 80.07。',
      };
    } else {
      const n = seenRequests.filter((b) => (b.attachments || []).length === 1).length;
      const mk = (title, amount, orderTotal) => ({
        type: 'add_expense', date: '2026-12-20', time: '', title, category: '餐飲美食',
        currency: 'CNY', amount, account: '', deductNow: false, note: '',
        orderStore: '盒馬 幸福城店', orderTotal, confidence: 95,
      });
      payload = n === 1
        ? { reply: '黃豆芽、娃娃菜', actions: [mk('黃豆芽', 5.25, null), mk('黃心小娃娃菜', 5.26, null)] }
        : { reply: '豆腐、藍莓，總計 162.26', actions: [mk('內酯豆腐', 2.25, 162.26), mk('雲南藍莓', 35.02, 162.26)] };
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, provider: body.provider, model: body.model, text: JSON.stringify(payload) }),
    });
  });

  const png1 = path.join(os.tmpdir(), 'wealth-ledger-tiny-33a.png');
  const png2 = path.join(os.tmpdir(), 'wealth-ledger-tiny-33b.png');
  fs.writeFileSync(png1, Buffer.from(TINY_PNG_BASE64, 'base64'));
  fs.writeFileSync(png2, Buffer.from(TINY_PNG_BASE64, 'base64'));

  await page.locator('#btn-ai-copilot-fab').click();
  await expect(page.locator('#ai-copilot-drawer')).toBeVisible();
  await page.locator('#btn-ai-copilot-plus').click();
  const [fc] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('#ai-copilot-plus-menu label:has(#ai-copilot-file)').click(),
  ]);
  await fc.setFiles([png1, png2]);
  await expect(page.locator('#ai-copilot-thumbs img')).toHaveCount(2);
  await page.locator('#btn-ai-copilot-send').click();

  const messages = page.locator('#ai-copilot-messages');
  await expect(messages).toContainText('多圖合併', { timeout: 15000 });
  await expect(messages).toContainText('80.07');
  // 合併提示詞須含退差與不重複減優惠規則
  expect(seenRequests[2].prompt).toContain('稱重退差');
  expect(seenRequests[2].prompt).toContain('嚴禁再減「共優惠」');
  await expect(messages).not.toContainText('162.26');
  // 只剩 1 筆待確認支出（不是逐張各記）
  await expect(page.locator('[data-copilot-run]')).toHaveCount(1);
  expect(seenRequests).toHaveLength(3);
  expect((seenRequests[2].attachments || []).length).toBe(2);

  await page.locator('[data-copilot-run]').click();
  const state = await readState(page);
  expect(state.randomExpenses).toHaveLength(1);
  expect(state.randomExpenses[0].amount).toBe(80.07);
  expect(state.randomExpenses[0].title).toBe('盒馬 幸福城店');
  expect(state.randomExpenses[0].note).toContain('黃豆芽');
  expect(state.randomExpenses[0].note).toContain('雲南藍莓');
  expect(state.randomExpenses[0].note).toContain('稱重退差已入帳');
  expect(state.randomExpenses[0].note).toContain('1.06');
  expect(state.randomExpenses[0].note).toContain('淨支出 CNY 80.07');
  expect(errors).toEqual([]);
});


test('34. 購物清單 items：多圖合併（同測試33）逐項存單價/規格/數量，列表可展開、比價標最低/最高/最近、手動編輯增刪改', async ({ page }) => {
  const errors = trackPageErrors(page);
  // 預置：舊一筆藍莓（單價 39.90，供比價最高）＋一筆無 items 的舊資料（不可壞）
  await gotoApp(page, {
    seed: blankState({
      randomExpenses: [
        {
          id: 'rexp-old-blueberry', date: '2026-12-01', category: '餐飲美食', title: '全聯',
          currency: 'CNY', amount: 39.9, account: '', deductStatus: 'paid', note: '',
          items: [{ name: '雲南藍莓', spec: '125g/盒', qty: 1, unit: '盒', unitPrice: 39.9, subtotal: 39.9, currency: 'CNY' }],
        },
        {
          id: 'rexp-legacy', date: '2026-11-20', category: '餐飲美食', title: '舊支出無清單',
          currency: 'TWD', amount: 100, account: '', deductStatus: 'paid', note: '',
        },
      ],
    }),
  });
  await page.evaluate(
    ({ cfgKey, entriesJson }) => {
      let cfg = {};
      try { cfg = JSON.parse(localStorage.getItem(cfgKey) || '{}'); } catch (e) { cfg = {}; }
      cfg.aiKeys = JSON.parse(entriesJson);
      localStorage.setItem(cfgKey, JSON.stringify(cfg));
    },
    {
      cfgKey: CFG_KEY,
      entriesJson: JSON.stringify([
        { id: 'aikey-e2e-items-1', label: 'Groq #1', provider: 'groq', model: 'llama-3.3-70b-versatile', apiKey: 'gsk-playwright-mock-key-items-1', baseUrl: '', enabled: true, _updatedAt: Date.now() },
      ]),
    },
  );
  await page.reload();
  await page.locator('.tab-btn[data-tab="overview"]').waitFor({ state: 'visible' });

  const seenRequests = [];
  await page.route('**/api/ai', async (route) => {
    const body = await route.request().postDataJSON();
    seenRequests.push(body);
    const attCount = Array.isArray(body.attachments) ? body.attachments.length : 0;
    let payload;
    if (attCount >= 2) {
      const idxs = [...String(body.prompt || '').matchAll(/^(\d+)\. \[第 \d+ 張\]/gm)].map((m) => Number(m[1]));
      payload = {
        groups: [{ store: '盒馬 幸福城店', orderTotal: 81.13, orderRefund: 1.06, currency: 'CNY', indexes: idxs, note: '同一訂單' }],
        duplicates: [],
        summary: '多圖合併：4 項明細整合為 1 筆支出，盒馬 幸福城店，實付 CNY 81.13，稱重退差已入帳 -1.06，淨支出 CNY 80.07。',
      };
    } else {
      const n = seenRequests.filter((b) => (b.attachments || []).length === 1).length;
      const mk = (title, amount, spec, qty, unit, unitPrice, orderTotal) => ({
        type: 'add_expense', date: '2026-12-20', time: '', title, spec, qty, unit, unitPrice,
        category: '餐飲美食', currency: 'CNY', amount, account: '', deductNow: false, note: '',
        orderStore: '盒馬 幸福城店', orderTotal, confidence: 95,
      });
      payload = n === 1
        ? { reply: '黃豆芽、娃娃菜', actions: [mk('黃豆芽', 5.25, '300g', 1, '袋', 5.25, null), mk('黃心小娃娃菜', 5.26, '400g', 1, '包', 5.26, null)] }
        : { reply: '豆腐、藍莓', actions: [mk('內酯豆腐', 2.25, '350g', 1, '盒', 2.25, 81.13), mk('雲南藍莓', 35.02, '125g/盒', 1, '盒', 35.02, 81.13)] };
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, provider: body.provider, model: body.model, text: JSON.stringify(payload) }),
    });
  });

  const png1 = path.join(os.tmpdir(), 'wealth-ledger-tiny-34a.png');
  const png2 = path.join(os.tmpdir(), 'wealth-ledger-tiny-34b.png');
  fs.writeFileSync(png1, Buffer.from(TINY_PNG_BASE64, 'base64'));
  fs.writeFileSync(png2, Buffer.from(TINY_PNG_BASE64, 'base64'));

  await page.locator('#btn-ai-copilot-fab').click();
  await expect(page.locator('#ai-copilot-drawer')).toBeVisible();
  await page.locator('#btn-ai-copilot-plus').click();
  const [fc] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('#ai-copilot-plus-menu label:has(#ai-copilot-file)').click(),
  ]);
  await fc.setFiles([png1, png2]);
  await page.locator('#btn-ai-copilot-send').click();
  await expect(page.locator('#ai-copilot-messages')).toContainText('80.07', { timeout: 15000 });
  // 辨識提示詞須要求逐項單價/規格，合併清單須帶單價供去重
  expect(seenRequests[0].systemPrompt).toContain('unitPrice');
  expect(seenRequests[2].prompt).toContain('單價：35.02');
  await expect(page.locator('[data-copilot-run]')).toHaveCount(1);
  await page.locator('[data-copilot-run]').click();

  let state = await readState(page);
  const merged = state.randomExpenses.find((r) => r.title === '盒馬 幸福城店');
  expect(merged).toBeTruthy();
  expect(merged.amount).toBe(80.07);
  expect(merged.items).toHaveLength(4);
  const blueberry = merged.items.find((it) => it.name === '雲南藍莓');
  expect(blueberry).toMatchObject({ spec: '125g/盒', qty: 1, unit: '盒', unitPrice: 35.02, subtotal: 35.02, currency: 'CNY' });
  expect(merged.items.find((it) => it.name === '黃豆芽')).toMatchObject({ spec: '300g', unitPrice: 5.25, subtotal: 5.25 });

  // 支出列表展開購物清單表格
  await page.locator('#btn-ai-copilot-close').click();
  await goToTab(page, 'expenses');
  await page.locator('button[data-action="toggle-exp-items"]', { hasText: '清單 4 項' }).click();
  const itemsTable = page.locator('[data-exp-items-table]:visible');
  await expect(itemsTable).toContainText('雲南藍莓');
  await expect(itemsTable).toContainText('125g/盒');
  await expect(itemsTable).toContainText('35.02');

  // 比價查詢（模糊品名）：最低/最近 35.02（盒馬）、最高 39.9（全聯）
  await page.locator('#price-compare-q').fill('藍莓');
  const compare = page.locator('#price-compare-results');
  await expect(compare).toContainText('最低 CNY 35.02');
  await expect(compare).toContainText('最高 CNY 39.9');
  await expect(compare).toContainText('最近 CNY 35.02');
  await expect(compare).toContainText('全聯');
  await expect(compare).toContainText('2026-12-01');
  await expect(page.locator('[data-price-compare-table] tbody tr')).toHaveCount(2);

  // 手動編輯 items：改藍莓單價、刪黃豆芽、新增牛奶一項
  const mergedRow = page.locator('#random-exp-tbody tr', { hasText: '盒馬 幸福城店' }).first();
  await mergedRow.locator('button[data-action="edit-random-exp"]').click();
  await expect(page.locator('#exp-items-editor [data-exp-item-row]')).toHaveCount(4);
  const bbRow = page.locator('#exp-items-editor [data-exp-item-row]', { has: page.locator('input[data-item-field="name"][value="雲南藍莓"]') });
  await bbRow.locator('input[data-item-field="unitPrice"]').fill('34');
  await expect(bbRow.locator('input[data-item-field="subtotal"]')).toHaveValue('34');
  const sproutRow = page.locator('#exp-items-editor [data-exp-item-row]', { has: page.locator('input[data-item-field="name"][value="黃豆芽"]') });
  await sproutRow.locator('[data-item-del]').click();
  await page.locator('#btn-exp-item-add').click();
  const newRow = page.locator('#exp-items-editor [data-exp-item-row]').last();
  await newRow.locator('input[data-item-field="name"]').fill('測試牛奶');
  await newRow.locator('input[data-item-field="spec"]').fill('1L');
  await newRow.locator('input[data-item-field="qty"]').fill('2');
  await newRow.locator('input[data-item-field="unit"]').fill('瓶');
  await newRow.locator('input[data-item-field="unitPrice"]').fill('9.9');
  await expect(newRow.locator('input[data-item-field="subtotal"]')).toHaveValue('19.8');
  await page.locator('#modal-form button[type="submit"]').click();

  state = await readState(page);
  const edited = state.randomExpenses.find((r) => r.title === '盒馬 幸福城店');
  expect(edited.amount).toBe(80.07);
  expect(edited.items).toHaveLength(4);
  expect(edited.items.find((it) => it.name === '雲南藍莓').unitPrice).toBe(34);
  expect(edited.items.some((it) => it.name === '黃豆芽')).toBe(false);
  expect(edited.items.find((it) => it.name === '測試牛奶')).toMatchObject({ spec: '1L', qty: 2, unit: '瓶', unitPrice: 9.9, subtotal: 19.8 });
  // 舊資料無 items 不壞
  expect(state.randomExpenses.find((r) => r.id === 'rexp-legacy').amount).toBe(100);
  expect(errors).toEqual([]);
});

test('35. 購物清單 items：拍照批次合併為一筆時逐項存單價/規格/數量', async ({ page }) => {
  const errors = trackPageErrors(page);
  await gotoApp(page, { seed: blankState() });
  await page.evaluate(
    ({ cfgKey, entryJson }) => {
      let cfg = {};
      try { cfg = JSON.parse(localStorage.getItem(cfgKey) || '{}'); } catch (e) { cfg = {}; }
      cfg.aiKeys = [JSON.parse(entryJson)];
      localStorage.setItem(cfgKey, JSON.stringify(cfg));
    },
    {
      cfgKey: CFG_KEY,
      entryJson: JSON.stringify({
        id: 'aikey-e2e-items-batch', label: 'Groq #1', provider: 'groq',
        model: 'llama-3.3-70b-versatile', apiKey: 'gsk-playwright-mock-key-items-batch',
        baseUrl: '', enabled: true, _updatedAt: Date.now(),
      }),
    },
  );
  await page.reload();
  await page.locator('.tab-btn[data-tab="overview"]').waitFor({ state: 'visible' });

  const seenPrompts = [];
  await page.route('**/api/ai', async (route) => {
    const body = await route.request().postDataJSON();
    seenPrompts.push(body.prompt || '');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true, provider: 'groq', model: 'llama-3.3-70b-versatile',
        text: JSON.stringify({
          expenses: [
            { date: '2026-12-07', time: '', category: '餐飲美食', title: '蘋果', spec: '500g', qty: 2, unit: '袋', unitPrice: 5.08, amount: 10.16, currency: 'CNY', account: '', note: '', confidence: 95 },
            { date: '2026-12-07', time: '', category: '餐飲美食', title: '雞蛋', spec: '12入', qty: 1, unit: '盒', unitPrice: 20.06, amount: 20.06, currency: 'CNY', account: '', note: '', confidence: 95 },
            { date: '2026-12-07', time: '', category: '餐飲美食', title: '雲南藍莓', spec: '125g/盒', qty: 1, unit: '盒', unitPrice: 35.02, amount: 35.02, currency: 'CNY', account: '', note: '', confidence: 95 },
          ],
          order: { store: '盒馬 幸福城店', orderTotal: 65.24, orderRefund: 0, currency: 'CNY' },
        }),
      }),
    });
  });

  const pngPath = path.join(os.tmpdir(), 'wealth-ledger-tiny-35.png');
  fs.writeFileSync(pngPath, Buffer.from(TINY_PNG_BASE64, 'base64'));
  await goToTab(page, 'expenses');
  await page.locator('#btn-photo-batch-expense').click();
  const [fc] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('label:has(#qpb-file-input)').click(),
  ]);
  await fc.setFiles(pngPath);
  await page.locator('#btn-qpb-run-ai').click();
  await expect(page.locator('#qpb-list-body > div')).toHaveCount(3);
  expect(seenPrompts[0]).toContain('unitPrice');
  await page.locator('#btn-qpb-merge').click();
  await expect(page.locator('#qpb-list-body > div')).toHaveCount(1);
  await page.locator('#modal-form button[type="submit"]').click();

  const state = await readState(page);
  expect(state.randomExpenses).toHaveLength(1);
  expect(state.randomExpenses[0].amount).toBe(65.24);
  expect(state.randomExpenses[0].items).toHaveLength(3);
  expect(state.randomExpenses[0].items.find((it) => it.name === '蘋果'))
    .toMatchObject({ spec: '500g', qty: 2, unit: '袋', unitPrice: 5.08, subtotal: 10.16, currency: 'CNY' });
  expect(state.randomExpenses[0].items.find((it) => it.name === '雲南藍莓').unitPrice).toBe(35.02);
  expect(errors).toEqual([]);
});

