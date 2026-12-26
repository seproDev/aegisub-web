// Helpers for driving Aegisub in a browser.
import { chromium, firefox } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

export const media = (name) => new URL('media/' + name, import.meta.url).pathname;

export async function launch({ browser = 'chromium', url = process.env.AEGISUB_URL || 'http://localhost:8421/', nativePickers = false, ...options } = {}) {
  // Chromium is muted by Playwright, Firefox isn't
  const b = await (browser === 'firefox' ? firefox.launch({ firefoxUserPrefs: { 'media.volume_scale': '0.0' } }) : chromium.launch({ args: ['--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] }));
  const context = await b.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true, ...options });
  const page = await context.newPage();
  // Native pickers can't be automated; without them the app uses <input type=file> and downloads
  if (!nativePickers) await page.addInitScript(() => { delete window.showOpenFilePicker; delete window.showSaveFilePicker; delete window.showDirectoryPicker; });
  const log = [];
  page.on('console', (m) => log.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => log.push('[pageerror] ' + (e.stack || e)));
  await page.goto(url);
  const app = {
    browser: b, context, page, log,
    ready: () => page.waitForFunction(() => window.wxElementRegistry && [...wxElementRegistry.elements.values()].length > 20, null, { timeout: 25000 }),
    shot: (path) => page.screenshot({ path }),
    drop: async (...paths) => {
      const files = paths.map((p) => ({ name: basename(p), data: readFileSync(p).toString('base64') }));
      const transfer = await page.evaluateHandle((files) => {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(new File([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], f.name));
        return dt;
      }, files);
      await page.dispatchEvent('body', 'drop', { dataTransfer: transfer });
    },
    // Choose a menu item by the start of its label, e.g. menu('File', 'Save Subtitles as')
    menu: async (title, item) => {
      await page.getByText(title, { exact: true }).first().click();
      const text = item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      await page.locator('div:not(:has(div))', { hasText: new RegExp('^(\\S+)?[\\s✓]*' + text + (item.endsWith('...') ? '$' : '')) }).first().click();
      await page.waitForTimeout(700);
    },
    // Save and return the script as the browser downloads it
    save: async (key = 'ControlOrMeta+s') => {
      const download = page.waitForEvent('download', { timeout: 10000 });
      await page.keyboard.press(key);
      return readFileSync(await (await download).path(), 'utf8');
    },
    read: (path) => page.evaluate((p) => FS.readFile(p, { encoding: 'utf8' }), path),
    // Errors which aren't part of normal operation
    problems: () => log.filter((l) => /^\[(error|pageerror)\]|failed|abort/i.test(l)),
    close: () => b.close(),
  };
  await app.ready().catch((e) => { throw new Error('Aegisub did not start:\n' + log.join('\n'), { cause: e }); });
  await page.waitForTimeout(500);
  return app;
}
