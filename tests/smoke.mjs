import { chromium } from 'playwright';
import fs from 'node:fs';

const base = process.env.BASE_URL || 'http://127.0.0.1:8787';
const executablePath = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
].find((candidate) => fs.existsSync(candidate));

const browser = await chromium.launch({ executablePath, headless: true });
const errors = [];

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });

  await page.goto(base);
  await page.waitForSelector('tr[data-path]');

  const name = `ui-test-${Date.now()}`;
  const path = `/sdcard/${name}`;
  await page.click('#newFolderBtn');
  await page.fill('#modalInput', name);
  await page.click('#modalConfirm');
  await page.waitForSelector(`tr[data-path="${path}"]`);

  await page.check(`input[data-check="${path}"]`);
  await page.click('#deleteBtn');
  await page.click('#modalConfirm');
  await page.waitForSelector(`tr[data-path="${path}"]`, { state: 'detached' });

  await page.fill('#searchInput', 'Download');
  await page.waitForTimeout(700);
  if ((await page.locator('tr[data-path]').count()) < 1) throw new Error('搜索没有返回结果');
  await page.fill('#searchInput', '');
  await page.waitForTimeout(700);

  await page.screenshot({ path: `${process.env.TEMP || '/tmp'}/adb-fm-desktop.png` });

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mobile.goto(base);
  await mobile.waitForSelector('tr[data-path]');
  const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 1) throw new Error(`手机端页面横向溢出：${overflow}`);
  await mobile.screenshot({ path: `${process.env.TEMP || '/tmp'}/adb-fm-mobile.png` });

  if (errors.length) throw new Error(errors.join('\n'));
  console.log('UI smoke test passed: desktop/mobile/create/delete/search');
} finally {
  await browser.close();
}
