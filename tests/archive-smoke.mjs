import { chromium } from 'playwright';
import fs from 'node:fs';

const executablePath = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].find((candidate) => fs.existsSync(candidate));

const browser = await chromium.launch({ executablePath, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto('http://127.0.0.1:8787');
  await page.waitForSelector('tr[data-path]');
  await page.fill('#pathInput', '/sdcard/Download');
  await page.press('#pathInput', 'Enter');
  await page.waitForTimeout(800);
  await page.fill('#searchInput', 'markdown本地编辑器');
  await page.waitForTimeout(900);
  const row = page.locator('tr[data-path="/sdcard/Download/markdown本地编辑器.rar"]');
  await row.dblclick();
  await page.waitForSelector('#modalDownload');
  const text = await page.locator('#modalBody').innerText();
  if (!text.includes('压缩包或二进制文件')) throw new Error('缺少二进制文件提示');
  if (await page.locator('#modalBody pre').count()) throw new Error('仍然渲染了二进制文本');
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('archive UI smoke test passed');
} finally {
  await browser.close();
}
