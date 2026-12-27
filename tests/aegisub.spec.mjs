import { expect, test as base } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { launch, media } from './app.mjs';

const test = base.extend({
  app: async ({}, use, info) => {
    const app = await launch({ browser: info.project.name });
    await use(app);
    const problems = app.problems();
    await app.close();
    expect(problems).toEqual([]);
  },
});

const events = (script) => script.split(/\r?\n/).filter((l) => /^(Dialogue|Comment):/.test(l));
const inputs = (app, pattern) => app.page.evaluate((source) =>
  [...document.querySelectorAll('input[type=text]')].map((e) => e.value).filter((v) => new RegExp(source).test(v)), pattern.source);
// "0:00:02.503 - 60" in the box under the video
const frame = async (app) => Number((await inputs(app, /^\d:\d\d:\d\d\.\d{3} - \d+$/))[0]?.split(' - ')[1]);

async function openScript(app) {
  await app.drop(media('script.ass'));
  await expect.poll(() => app.page.title()).toContain('script.ass');
  await app.page.waitForTimeout(500);
}

async function openVideo(app) {
  await app.drop(media('script.ass'), media('clip.mkv'));
  await expect.poll(() => frame(app), { timeout: 30000 }).toBe(0);
  await app.page.waitForTimeout(1500);
}

test('edits, saves and undoes a line', async ({ app }) => {
  await openScript(app);
  await app.page.mouse.click(700, 125);
  await app.page.keyboard.press('End');
  await app.page.keyboard.type(' edited');
  await expect.poll(() => app.page.title()).toMatch(/^\*/);
  expect(events(await app.save())[0]).toMatch(/First line of the port test edited$/);
  await app.page.mouse.click(700, 500);
  await app.page.keyboard.press('ControlOrMeta+z');
  expect(events(await app.save())[0]).toMatch(/First line of the port test$/);
});

test('saves under a new name without changing the script', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await app.menu('File', 'Save Subtitles as');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('renamed.ass');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('renamed.ass');
  const saved = events(readFileSync(await (await download).path(), 'utf8'));
  expect(saved).toHaveLength(4);
  expect(saved[2]).toContain('Überprüfung, Ελληνικά, Кириллица');
});

test('plays video in real time and stops', async ({ app }) => {
  await openVideo(app);
  await app.page.keyboard.press('ControlOrMeta+p');
  await expect.poll(() => frame(app)).toBeGreaterThan(10);
  const [start, t] = [await frame(app), Date.now()];
  await app.page.waitForTimeout(3000);
  const rate = (await frame(app) - start) / ((Date.now() - t) / 1000);
  expect(rate).toBeGreaterThan(21);
  expect(rate).toBeLessThan(27);
  await app.page.keyboard.press('ControlOrMeta+p');
  await app.page.waitForTimeout(500);
  const stopped = await frame(app);
  await app.page.waitForTimeout(500);
  expect(await frame(app)).toBe(stopped);
});

test('plays both channels of stereo audio', async ({ app }) => {
  const { page } = app;
  await page.evaluate(() => {
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (to, ...rest) {
      if (to === this.context.destination) {
        const split = this.context.createChannelSplitter(2);
        connect.call(this, split);
        window.sides = [0, 1].map((i) => {
          const side = this.context.createAnalyser();
          side.fftSize = 8192;
          connect.call(split, side, i);
          return side;
        });
      }
      return connect.call(this, to, ...rest);
    };
  });
  await app.drop(media('stereo.flac'));
  await page.waitForFunction(() => window.sides);
  await page.mouse.click(102, 228); // play the current line
  await page.waitForTimeout(1500);
  // The strongest frequency on each side, and how much of the sound is something else
  const heard = await page.evaluate(() => sides.map((side) => {
    const levels = new Float32Array(side.frequencyBinCount);
    side.getFloatFrequencyData(levels);
    const power = levels.map((db) => 10 ** (db / 10));
    const peak = power.indexOf(Math.max(...power));
    const sum = (a) => a.reduce((x, y) => x + y, 0);
    return { frequency: peak * side.context.sampleRate / side.fftSize, rest: 1 - sum(power.slice(peak - 4, peak + 5)) / sum(power) };
  }));
  for (const [i, frequency] of [440, 1000].entries()) {
    expect(Math.abs(heard[i].frequency - frequency)).toBeLessThan(6);
    expect(heard[i].rest).toBeLessThan(0.001);
  }
});

test('zooms the video in small steps, or to any size in the list', async ({ app }) => {
  const { page } = app;
  await openVideo(app);
  const zoom = () => inputs(app, /%$/);
  expect(await zoom()).toEqual(['50%']);
  await page.mouse.move(250, 250);
  await page.mouse.wheel(0, app.browser.browserType().name() === 'chromium' ? -120 : -40); // one notch
  await expect.poll(zoom).toEqual(['62.5%']);
  const list = page.locator('[data-wx-combo] select').filter({ has: page.locator('option', { hasText: '62.5%' }) });
  expect(await list.locator('option').count()).toBeGreaterThan(20); // not only those starting with 62.5%
  await list.selectOption('25%');
  await expect.poll(zoom).toEqual(['25%']);
});

test('a long log can be scrolled', async ({ app }) => {
  const { page } = app;
  await app.drop(media('log.lua'));
  await page.waitForTimeout(1500);
  await app.menu('Automation', 'Long log');
  const log = page.locator('#window-container textarea');
  await expect(log).toHaveValue(/line 60/);
  const position = () => log.evaluate((e) => e.scrollTop);
  const end = await log.evaluate((e) => e.scrollHeight - e.clientHeight);
  await expect.poll(async () => Math.abs(await position() - end)).toBeLessThan(2);
  await log.hover();
  await page.mouse.wheel(0, -200);
  await expect.poll(position).toBeLessThan(end - 50);
  expect(await log.evaluate((e) => getComputedStyle(e).resize)).toBe('none');
});

test('plays a video which is too large for the memory', async ({ app }) => {
  const { page } = app;
  // Addresses above 2 GB are negative numbers in JavaScript. Long videos get there with their audio.
  await page.evaluate(() => {
    for (let size = 64 << 20; size > 1000; size >>= 2) while (Module._malloc(size) >>> 0 < 2 ** 31);
  });
  const open = async (menu, item) => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), app.menu(menu, item)]);
    await chooser.setFiles(media('large.mkv'));
  };
  await openScript(app);
  await open('Video', 'Open Video');
  await expect.poll(() => frame(app), { timeout: 30000 }).toBe(0);
  await page.waitForTimeout(1500);
  await page.mouse.click(14, 443); // play
  await expect.poll(() => frame(app), { timeout: 15000 }).toBeGreaterThan(60);
  await open('Audio', 'Open Audio File'); // the same file once more
  const before = await frame(app);
  await expect.poll(() => frame(app), { timeout: 15000 }).toBeGreaterThan(before + 60);
  // Closing it waits for the thread which reads it
  await open('Audio', 'Open Audio File');
  await app.menu('Audio', 'Close Audio');
  await app.menu('Video', 'Close Video');
  await app.menu('Timing', 'Shift Times'); // still alive
  await expect(page.locator('.window-titlebar:visible')).toHaveCount(1);
});

test('uses the fonts installed on the computer', async ({}, info) => {
  test.skip(info.project.name === 'firefox', 'Firefox does not offer them');
  const app = await launch({ permissions: ['local-fonts'] });
  try {
    const fonts = await app.page.evaluate(async () => (await queryLocalFonts()).map((f) => f.family));
    const font = fonts.find((f) => !f.startsWith('Liberation'));
    test.skip(!font, 'There are no other fonts here');
    await openVideo(app);
    const copied = () => app.page.evaluate(() => { try { return FS.readdir('/tmp/installed-fonts').length; } catch { return 0; } });
    const before = await copied();
    expect(before).toBeLessThan(10); // only those which are used
    await app.page.mouse.click(700, 335);
    await app.page.keyboard.press('Home');
    await app.page.keyboard.type('{\\fn' + font + '}');
    await expect.poll(copied).toBeGreaterThan(before);
  } finally {
    await app.close();
  }
});

test('shows the video when it is opened from the menu', async ({ app }) => {
  const { page } = app;
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), app.menu('Video', 'Open Video')]);
  await chooser.setFiles(media('clip.mkv'));
  await expect.poll(() => frame(app), { timeout: 30000 }).toBe(0);
  // The test picture has red, green and blue bars
  const ok = page.getByRole('button', { name: 'OK', exact: true }).last();
  const colours = async () => {
    // Aegisub asks which resolution an empty script should get, among others
    if (await ok.isVisible()) await ok.click();
    return page.evaluate(() => {
    const canvas = [...document.querySelectorAll('canvas')].find((c) => c.id.startsWith('glcanvas'));
    const gl = canvas.getContext('webgl');
    if (canvas.width < 2) return 'nothing';
    return [1 / 12, 3 / 12, 7 / 12].map((x) => {
      const p = new Uint8Array(4);
      gl.readPixels(canvas.width * x, canvas.height / 3, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
      return [...p.slice(0, 3)].map((v) => (v > 245 ? 1 : v < 10 ? 0 : `(${v})`)).join(''); // off by 20 with the wrong matrix
    }).join(' ') + ' ' + (canvas.getBoundingClientRect().width > 300);
    });
  };
  await expect.poll(colours, { timeout: 15000 }).toBe('100 010 001 true');
});

test('moves a line by dragging it on the video', async ({ app }) => {
  const { page } = app;
  await openVideo(app);
  await page.mouse.click(400, 505); // the line with \pos(640,120)
  await page.waitForTimeout(700);
  await page.mouse.click(14, 80); // drag tool
  await page.waitForTimeout(500);
  await page.mouse.move(348, 104); // 640,120 at 50% zoom
  await page.waitForTimeout(200);
  await page.mouse.down();
  await page.mouse.move(398, 144, { steps: 6 });
  await page.waitForTimeout(200);
  await page.mouse.up();
  await page.waitForTimeout(500);
  const [, x, y] = /\\pos\((\d+),(\d+)\)/.exec(events(await app.save())[1]);
  expect(Math.abs(x - 740)).toBeLessThanOrEqual(4);
  expect(Math.abs(y - 200)).toBeLessThanOrEqual(4);
});

test('runs Lua and MoonScript automation', async ({ app }) => {
  await openScript(app);
  await app.menu('Automation', 'Select overlaps'); // MoonScript
  await app.menu('Automation', 'Add edgeblur');
  const lines = events(await app.save());
  expect(lines[0]).toMatch(/,First line/);
  expect(lines[1]).toContain('{\\be1}{\\pos(640,120)'); // the line which starts during the first one
});

test('provides the modules automation scripts rely on', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await app.menu('Automation', 'Automation...');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add', exact: true }).click()]);
  await chooser.setFiles(media('modules.lua'));
  await page.waitForTimeout(1200);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await app.menu('Automation', 'Module test');
  expect(events(await app.save()).join('\n')).toContain('sub=abc <123> def <45>;subs=a-b-;match=3keyvalue6-10;find=3;split=a|b|c;' +
    'badre=false;upper=STRASSE É;len=8;bit=7,240,000000ff,-2147483648;lfs=directorynil;dir=7;lpeg=4;pack=3;goto=8;label=134|;lua52=one|two|one,nil,exit,127,6,nil,cdata,ffffffffffffffff 3000000000,a,1,2,true,€,table;yutils=0,0,30,20;fonts=ok;clipper=175;ffi=42true;insert=falseOut of range line index');
});

test('installs scripts dropped on the page and keeps them', async ({ app }) => {
  const { page } = app;
  await app.drop(media('scripts.zip')); // a macro using DependencyControl, and a module
  await page.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('1 macro');
  await page.waitForTimeout(3000); // stored in the background
  await page.reload();
  await app.ready();
  app.log.length = 0; // Firefox reports the old page's workers being stopped
  await openScript(app);
  await app.menu('Automation', 'Port test');
  // DependencyControl looks for updates after running a macro, in vain for this one
  await page.locator('button', { hasText: /^Close$/ }).click({ timeout: 20000 }); // not the title bar's, which cancels
  await page.waitForTimeout(500);
  expect(events(await app.save())[0]).toContain('hello from a module Linux wasm32 true');
});

test('a newer version of a script replaces the installed one', async ({ app }) => {
  const install = (text) => app.page.evaluate((text) =>
    Module.scripts.install([{ path: 'version.lua', blob: new Blob([text]) }]), `script_name = "Version"\n${text}`);
  await install('aegisub.register_macro("Old version", "", function() end) -- the longer one of the two');
  await install('aegisub.register_macro("New version", "", function() end)');
  await app.page.waitForTimeout(1500);
  await app.page.getByText('Automation', { exact: true }).first().click();
  await expect(app.page.getByText('New version')).toBeVisible();
  await expect(app.page.getByText('Old version')).toHaveCount(0);
});

test("a script's dialog keeps the main window from being used", async ({ app }) => {
  const { page } = app;
  const windows = () => page.locator('.window-titlebar-close:visible').count();
  await openScript(app);
  await app.drop(media('dialog.lua'));
  await expect(page.locator('#toast')).toContainText('1 macro');
  await page.waitForTimeout(1000);
  await app.menu('Automation', 'Dialog test');
  await expect.poll(windows).toBe(2); // the progress window and the script's
  await page.mouse.click(461, 58); // edits the style
  await page.mouse.click(700, 125);
  await page.keyboard.type('typed behind the dialog');
  await page.waitForTimeout(500);
  expect(await windows()).toBe(2);
  await page.getByRole('button', { name: 'OK', exact: true }).last().click();
  await expect.poll(windows).toBe(0);
  const line = events(await app.save())[0];
  expect(line).toContain(',Keep all,');
  expect(line).not.toContain('typed');
  await page.mouse.click(461, 58);
  await expect.poll(windows).toBe(1);
});

test('keyboard shortcuts work after a dialog closes', async ({ app }) => {
  await openScript(app);
  await app.menu('Automation', 'Add edgeblur'); // only a changed script can be saved
  await app.menu('File', 'Properties');
  await app.page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await app.page.waitForTimeout(500);
  expect(events(await app.save())).toHaveLength(4);
});

test('context menus open on a right click', async ({ app }) => {
  const { page } = app;
  const menu = page.locator('.wx-menu-popup');
  await openScript(app);
  await page.mouse.click(400, 211, { button: 'right' }); // the first line in the grid
  await menu.getByText('Duplicate Lines').click();
  await page.mouse.click(400, 193, { button: 'right' }); // the header
  await expect(menu.getByText('Characters Per Second')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  expect(events(await app.save())).toHaveLength(5);
});

test('times are overwritten while typing', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await page.mouse.click(200, 86); // the end time
  await page.keyboard.press('Home');
  await page.keyboard.type('0x0025'); // the letter is refused
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  expect(events(await app.save())[0]).toContain(',0:00:25.00,');
});

test('dialogs work with the keyboard', async ({ app }) => {
  const { page } = app;
  const focused = () => page.evaluate(() => { const e = document.activeElement; return e.closest('label')?.textContent.trim() || e.value || e.textContent.trim(); });
  const windows = () => page.locator('.window-titlebar-close:visible').count();
  await openScript(app);
  await app.menu('Timing', 'Shift Times');
  await expect.poll(focused).toBe('Time:');
  const order = [];
  for (let i = 0; i < 4; ++i) {
    await page.keyboard.press('Tab');
    await page.waitForTimeout(150);
    order.push(await focused());
  }
  expect(order).toEqual(['0:00:00.00', 'Forward', 'Backward', expect.anything()]);
  await page.keyboard.press('Shift+Tab');
  await page.waitForTimeout(150);
  await page.keyboard.press('ArrowLeft'); // to Forward
  await page.keyboard.press('Shift+Tab');
  await page.waitForTimeout(150);
  await page.keyboard.press('Home');
  await page.keyboard.type('00002');
  await page.keyboard.press('Enter');
  await expect.poll(windows).toBe(0);
  expect(events(await app.save())[0]).toContain(',0:00:02.00,0:00:06.00,');

  await app.menu('Edit', 'Find...');
  await page.waitForTimeout(300);
  await page.keyboard.type('comment line');
  await page.keyboard.press('Enter');
  await expect.poll(() => inputs(app, /^0:00:12/)).toHaveLength(1);
  await page.keyboard.press('Escape');
  await expect.poll(windows).toBe(0);
});

test('menus work with the keyboard and by pointing', async ({ app }) => {
  const { page } = app;
  const open = () => page.evaluate(() => [...document.querySelectorAll('.wx-menu-popup')].map((p) => p.innerText));
  await page.getByText('File', { exact: true }).click();
  await page.getByText('Timing', { exact: true }).hover();
  await expect.poll(open).toEqual([expect.stringContaining('Shift Times')]);
  await page.mouse.move(700, 600);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(open).toEqual([expect.stringContaining('Styles Manager')]);
  await page.keyboard.press('Escape');
  expect(await open()).toEqual([]);
  if (process.platform === 'darwin') return; // where Alt types characters
  await page.keyboard.press('Alt+t');
  await page.keyboard.press('Enter');
  await expect(page.locator('.window-titlebar-close:visible')).toHaveCount(1); // Shift Times
});

test('menus show the current state', async ({ app }) => {
  const { page } = app;
  const rows = async (title) => {
    await page.getByText(title, { exact: true }).first().click();
    await page.locator('.wx-menu-popup').waitFor();
    const text = await page.locator('.wx-menu-popup').innerText();
    await page.keyboard.press('Escape');
    return text;
  };
  await openVideo(app);
  expect(await rows('Edit')).toContain('Nothing to undo');
  await page.mouse.click(700, 335);
  await page.keyboard.type('X');
  await page.waitForTimeout(300);
  expect(await rows('Edit')).toContain('Undo modify text');
  await app.menu('View', 'Hide Tags');
  await app.menu('View', 'Show Tags');
  expect((await rows('View')).match(/✓.*Tags/g)).toEqual([expect.stringContaining('Show Tags')]);

  // The toolbar comes back above everything else
  const video = page.locator('canvas.gl-canvas');
  const { y } = await video.boundingBox();
  await app.menu('View', 'Hide Toolbar');
  await expect.poll(async () => (await video.boundingBox()).y).toBeLessThan(y);
  await app.menu('View', 'Show Toolbar');
  await expect.poll(async () => (await video.boundingBox()).y).toBe(y);
});

test('takes text in any script', async ({ app }, info) => {
  const { page } = app;
  await openScript(app);
  await page.mouse.click(700, 110);
  await page.keyboard.press('End');
  await page.keyboard.type(' ABC 日本語 عربي!');
  if (info.project.name === 'chromium') { // Playwright has no other way to do these
    const devtools = await app.context.newCDPSession(page);
    const key = async (key, code, keyCode, text, modifiers = 0) => {
      await devtools.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text, windowsVirtualKeyCode: keyCode, modifiers });
      await devtools.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers });
    };
    await key('ф', 'KeyA', 65, 'ф');
    await devtools.send('Input.imeSetComposition', { text: 'かんじ', selectionStart: 3, selectionEnd: 3 });
    await devtools.send('Input.insertText', { text: '漢字' });
    await page.waitForTimeout(300);
    expect(events(await app.save())[0]).toMatch(/test ABC 日本語 عربي!ф漢字$/);
    await key('z', 'KeyY', 90, undefined, 2); // Ctrl+Z on a German keyboard
    await page.waitForTimeout(300);
    expect(events(await app.save())[0]).not.toMatch(/漢字$/);
  } else {
    expect(events(await app.save())[0]).toMatch(/test ABC 日本語 عربي!$/);
  }
});

test('says so when it was closed', async ({ app }) => {
  await app.menu('File', 'Exit');
  await expect(app.page.getByText('Aegisub was closed.')).toBeVisible();
  await app.page.waitForTimeout(500);
  expect(app.problems()).toEqual([]);
  await app.page.getByRole('button', { name: 'Start again' }).click();
  await app.ready();
  app.log.length = 0; // Firefox reports the threads it stops when a page is left
});

test('resizes areas by dragging, and scrolls lists', async ({ app }) => {
  const { page } = app;
  await openVideo(app);
  const y = async () => (await page.getByRole('button', { name: 'Edit', exact: true }).last().boundingBox()).y;
  const before = await y();
  await page.mouse.move(900, 243);
  await page.mouse.down();
  await page.mouse.move(900, 300, { steps: 5 });
  await page.mouse.up(); // over a control
  await expect.poll(async () => await y() - before).toBeGreaterThan(40);
  await app.menu('View', 'Language');
  const list = page.locator('#window-container select[multiple]');
  await list.hover();
  await page.mouse.wheel(0, 100);
  await expect.poll(() => list.evaluate((e) => e.scrollTop)).toBeGreaterThan(20);
});

test('changes the font of a line only when one was chosen', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await page.mouse.click(630, 86);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForTimeout(500);
  expect(await page.title()).toMatch(/^script.ass/); // not modified
  await page.mouse.click(630, 86);
  await page.locator('#window-container [data-wx-combo] select').selectOption('Liberation Mono');
  await page.getByRole('button', { name: 'OK' }).click();
  await page.waitForTimeout(300);
  expect(events(await app.save())[0]).toMatch(/,\{\\fnLiberation Mono\}First line of the port test$/);
});

test('assistants start where the text goes', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await app.menu('Subtitle', 'Styling Assistant');
  await page.keyboard.type('Sign');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  await app.menu('Subtitle', 'Translation Assistant');
  await page.keyboard.type('Translated');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  const saved = events(await app.save());
  expect(saved[0]).toContain(',Sign,');
  expect(saved[1]).toMatch(/Translated$/);
});

test('fits large dialogs into a small window', async ({}, info) => {
  const app = await launch({ browser: info.project.name, viewport: { width: 1000, height: 600 } });
  await app.menu('View', 'Options');
  const button = await app.page.getByRole('button', { name: 'Cancel' }).boundingBox();
  expect(button.y + button.height).toBeLessThan(600);
  expect(await app.page.evaluate(() => [document.documentElement.scrollTop, document.body.scrollTop])).toEqual([0, 0]);
  await app.close();
});

test('dialogs keep their smallest size', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await app.menu('Subtitle', 'Styles Manager');
  await page.getByRole('button', { name: 'New', exact: true }).last().click();
  await expect(page.getByText('Style Editor')).toBeVisible();
  const box = () => page.locator('.window-resize-se').last().locator('..').boundingBox();
  const drag = async (corner, dx, dy) => {
    const handle = await page.locator('.window-resize-' + corner).last().boundingBox();
    const [x, y] = [handle.x + handle.width / 2, handle.y + handle.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(300);
  };
  const before = await box();
  await drag('se', 60, 40);
  const larger = await box();
  expect([larger.width - before.width, larger.height - before.height]).toEqual([60, 40]);
  await drag('se', -600, -400);
  const smallest = await box();
  expect(smallest.width).toBeGreaterThan(500);
  await drag('sw', 600, -400);
  expect(await box()).toEqual(smallest);
  await expect(page.getByText('Exception in event handler')).toHaveCount(0);
});

test('the style editor copes with a tiny page', async ({}, info) => {
  const app = await launch({ browser: info.project.name, viewport: { width: 700, height: 260 } });
  // The question about installed fonts would be in the way
  await app.page.addStyleTag({ content: '#question { display: none !important }' });
  await app.menu('Subtitle', 'Styles Manager');
  await app.page.getByRole('button', { name: 'New', exact: true }).last().click();
  await expect(app.page.getByText('Style Editor')).toBeVisible();
  await app.page.waitForTimeout(500);
  await app.shot(info.outputPath('tiny.png'));
  await expect(app.page.getByText('Exception in event handler')).toHaveCount(0);
  await app.close();
});

test('windows stay within reach', async ({ app }) => {
  const { page } = app;
  const bar = () => page.locator('.window-titlebar').last().boundingBox();
  await openScript(app);
  await app.menu('Timing', 'Shift Times');
  for (const [x, y] of [[1390, 895], [5, 0], [1390, 0], [5, 895]]) {
    const from = await bar();
    await page.mouse.move(Math.max(from.x, 0) + 30, from.y + 10);
    await page.mouse.down();
    await page.mouse.move(700, 400, { steps: 3 });
    await page.mouse.move(x, y, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const to = await bar();
    expect(to.y).toBeGreaterThanOrEqual(0);
    expect(to.y + to.height).toBeLessThanOrEqual(900);
    expect(to.x + to.width).toBeGreaterThanOrEqual(60);
    expect(to.x).toBeLessThanOrEqual(1340);
  }
  // The page gets smaller
  await page.setViewportSize({ width: 950, height: 600 });
  await expect.poll(async () => { const b = await bar(); return b.x >= 0 && b.x + b.width <= 950; }).toBe(true);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1400, height: 900 });
  await app.menu('View', 'Options');
  await page.setViewportSize({ width: 950, height: 600 });
  await expect.poll(async () => { const b = await page.getByRole('button', { name: 'Cancel' }).boundingBox(); return b.y + b.height <= 600; }).toBe(true);
});

test('dialogs stay above a video which is opened later', async ({ app }) => {
  await openScript(app);
  await app.menu('Timing', 'Shift Times');
  await app.drop(media('clip.mkv'));
  await expect.poll(() => frame(app), { timeout: 30000 }).toBe(0);
  const [dialog, video] = await app.page.evaluate(() => ['.window.toplevel', '.gl-canvas'].map((s) => Number(getComputedStyle(document.querySelector(s)).zIndex)));
  expect(dialog).toBeGreaterThan(video);
});

test('ends dragging when the button is released outside of the page', async ({ app }) => {
  const { page } = app;
  await openVideo(app);
  const line = () => page.evaluate(() => [...document.body.children].some((e) => e.tagName === 'DIV' && e.style.zIndex === '9000' && e.style.display !== 'none'));
  const y = await page.evaluate(() => Math.min(...[...document.querySelectorAll('select')].map((e) => e.getBoundingClientRect().top).filter((t) => t > 150)));
  await page.mouse.move(900, y - 6);
  await page.mouse.down();
  await page.mouse.move(1000, y + 40, { steps: 5 });
  expect(await line()).toBe(true);
  await page.mouse.move(1450, y + 60, { steps: 5 });
  await page.mouse.up();
  await page.mouse.move(300, 600);
  await page.waitForTimeout(300);
  expect(await line()).toBe(false);
});

test('hides a column at the first click', async ({ app }) => {
  const { page } = app;
  await openVideo(app);
  const actor = () => page.locator('.wx-menu-popup div', { hasText: /Actor/ }).last();
  const header = async () => { await page.mouse.click(60, 468, { button: 'right' }); await expect(actor()).toBeVisible(); };
  await header();
  await expect(actor()).toContainText('✓');
  await actor().click();
  await page.waitForTimeout(300);
  await header();
  await expect(actor()).not.toContainText('✓');
});

test('copies an image of the video', async ({}, info) => {
  test.skip(info.project.name !== 'chromium', 'Playwright can only grant access to the clipboard in Chromium');
  const app = await launch({ browser: 'chromium', permissions: ['clipboard-read', 'clipboard-write'] });
  await openVideo(app);
  await app.page.mouse.click(300, 200, { button: 'right' });
  await app.page.getByText('Copy image to Clipboard', { exact: true }).click();
  await expect.poll(() => app.page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    if (!item.types.includes('image/png')) return item.types;
    const image = await createImageBitmap(await item.getType('image/png'));
    return [image.width, image.height];
  })).toEqual([1280, 720]);
  await app.close();
});

test('keeps spaces in the actor and effect fields', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  const actor = await page.evaluateHandle(() => [...document.querySelectorAll('input[type=text]')].find((e) => e.value === 'Narrator'));
  await actor.click({ clickCount: 3 });
  await page.waitForTimeout(400);
  await page.keyboard.type('Jane Doe', { delay: 50 });
  await page.keyboard.press('Tab');
  await page.waitForTimeout(400);
  await page.keyboard.type('This effect', { delay: 50 });
  expect(await app.save()).toContain(',Jane Doe,0,0,0,This effect,');
});

test('a dropped script does not replace unsaved work', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await page.mouse.click(700, 125);
  await page.keyboard.type(' MY WORK');
  await page.waitForTimeout(300);
  await app.drop(media('script.ass'));
  await expect(page.getByText('Do you want to save changes')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  // Nor the one which is being saved
  await page.keyboard.press('ControlOrMeta+Shift+s');
  await expect(page.locator('.window-titlebar:visible')).toHaveCount(1);
  await page.waitForTimeout(300);
  await app.drop(media('script.ass'));
  await expect(page.locator('#toast')).toContainText('Close the dialog');
  const download = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  expect(readFileSync(await (await download).path(), 'utf8')).toContain('MY WORK');
});

test('knows whether there are unsaved changes', async ({ app }) => {
  const { page } = app;
  const modified = async () => (await page.title()).startsWith('*');
  await openScript(app);
  await page.mouse.click(700, 125);
  await page.keyboard.type('marker');
  await app.save();
  await expect.poll(modified).toBe(false);
  await page.keyboard.type('plus');
  await expect.poll(modified).toBe(true);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(modified).toBe(false);
  // A new script starts without any
  await page.keyboard.press('ControlOrMeta+n');
  await expect.poll(() => page.title()).toContain('Untitled');
  await page.waitForTimeout(300);
  expect(await modified()).toBe(false);
});

test('typing continues after using a menu', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await page.mouse.click(700, 125);
  await page.keyboard.press('End');
  await app.menu('View', 'Show Tags');
  await page.keyboard.type(' one');
  await page.getByText('Edit', { exact: true }).first().click();
  await page.keyboard.press('Escape');
  await page.keyboard.type(' two');
  // Text from an input method after a key which isn't a character
  await page.keyboard.type('xy');
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText('é and 漢字');
  expect(await app.save()).toContain('First line of the port test one twoxé and 漢字');
  // In the grid, too
  await page.mouse.click(400, 210);
  await app.menu('View', 'Hide Tags');
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('input[type=text]')].some((e) => e.value === 'Narrator'))).toBe(false);
});

test('input methods work after the question about fonts', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  if (await page.locator('#question').isVisible()) await page.getByRole('button', { name: 'Not now' }).click();
  await page.mouse.click(700, 125);
  await expect.poll(() => page.evaluate(() => !!document.activeElement.dataset.wxCanvasText)).toBe(true);
  // Even if the browser loses track
  await page.evaluate(() => document.activeElement.blur());
  await page.mouse.click(710, 125);
  await expect.poll(() => page.evaluate(() => !!document.activeElement.dataset.wxCanvasText)).toBe(true);
});

test('takes keys right after a click', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  const active = () => page.evaluate(() => document.activeElement.value);
  const start = await page.evaluate(() => { const r = [...document.querySelectorAll('input[type=text]')].find((e) => /^\d:\d\d:\d\d\.\d\d$/.test(e.value)).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
  for (const [row, digits, delay, time] of [[2, '0000345', 0, '0:00:03.45'], [3, '0000789', 50, '0:00:07.89']]) {
    await page.mouse.click(400, 192 + 18 * row);
    await page.mouse.click(...start);
    await page.keyboard.press('Home');
    await page.keyboard.type(digits, { delay });
    await expect.poll(active).toBe(time);
  }
  await app.menu('Subtitle', 'Resample Resolution');
  const boxes = page.locator('input[type=text]:visible');
  const width = (await boxes.evaluateAll((all) => all.map((e) => e.value))).lastIndexOf('1280');
  for (const [i, value] of [[width, '1920'], [width + 1, '1080']]) {
    await boxes.nth(i).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(value);
  }
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await page.waitForTimeout(500);
  expect(await app.save()).toMatch(/PlayResX: 1920\r?\nPlayResY: 1080/);
});

test('sliders work', async ({ app }) => {
  const { page } = app;
  await openVideo(app);
  const sliders = page.locator('input[type=range]:visible');
  const values = () => sliders.evaluateAll((all) => all.map((e) => Number(e.value)));
  const picture = () => page.screenshot({ clip: { x: 690, y: 75, width: 600, height: 80 } });
  const [before, start] = [await picture(), await values()];
  const drag = async (i) => {
    const b = await sliders.nth(i).boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + 15, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(800);
  };
  await drag(0); // zoom
  expect((await picture()).equals(before)).toBe(false);
  // The height and the volume are linked
  await drag(1);
  const after = await values();
  expect(after[1]).toBeGreaterThan(start[1] + 20);
  expect(after[2]).toBe(after[1]);
});

test('nothing overtakes the keys typed before it', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await page.mouse.click(700, 125);
  // Without a break between the keys and the click, as if the page was busy
  await page.evaluate(() => {
    const title = [...document.querySelectorAll('.wx-menu-title')].find((e) => e.textContent.trim() === 'Timing');
    const target = document.activeElement;
    for (const key of 'abcdefghij') {
      for (const type of ['keydown', 'keypress', 'keyup'])
        target.dispatchEvent(new KeyboardEvent(type, { key, code: 'Key' + key.toUpperCase(), keyCode: type === 'keypress' ? key.charCodeAt() : key.toUpperCase().charCodeAt(), charCode: type === 'keypress' ? key.charCodeAt() : 0, bubbles: true, cancelable: true }));
    }
    title.click();
  });
  await page.locator('.wx-menu-popup div:not(:has(div))', { hasText: /Shift Times/ }).first().click();
  await expect(page.locator('.window-titlebar:visible')).toHaveCount(1);
  await page.keyboard.press('Escape');
  expect(await app.save()).toContain('abcdefghij');
});

test('one Enter does one thing', async ({ app }) => {
  const { page } = app;
  await page.mouse.click(700, 125);
  await page.keyboard.type('Main text');
  const download = page.waitForEvent('download');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.locator('.window-titlebar:visible')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('m1.ass');
  await page.keyboard.press('Enter');
  expect(events(readFileSync(await (await download).path(), 'utf8'))).toHaveLength(1); // no second line
  // Renaming a style which is in use asks something
  await app.menu('Subtitle', 'Styles Manager');
  await page.getByRole('button', { name: 'Edit', exact: true }).last().click();
  await expect(page.getByText('Style Editor')).toBeVisible();
  await page.waitForTimeout(500);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Renamed');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Update script?')).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByText('Update script?')).toBeVisible();
});

test('number boxes use what they show', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await app.menu('Subtitle', 'Styles Manager');
  await page.getByRole('button', { name: 'New', exact: true }).last().click();
  await expect(page.getByText('Style Editor')).toBeVisible();
  await page.waitForTimeout(300);
  const margins = page.locator('input[type=text]:visible');
  const focused = () => page.evaluate(() => document.activeElement.value);
  await page.keyboard.type('Numbers');
  // The left margin is the first box which says 10
  const boxes = await margins.evaluateAll((all) => all.map((e, i) => (e.value === '10' ? i : -1)).filter((i) => i >= 0));
  await margins.nth(boxes[0]).click({ clickCount: 3 });
  await page.waitForTimeout(300);
  await page.keyboard.type('55');
  await page.keyboard.press('Tab');
  await expect.poll(focused).toBe('10'); // the next box
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('66');
  await page.keyboard.press('ArrowUp');
  await expect.poll(focused).toBe('67');
  await page.getByRole('button', { name: 'OK', exact: true }).last().click();
  await page.waitForTimeout(300);
  await page.locator('.window-titlebar-close:visible').last().click();
  expect(await app.save()).toMatch(/Style: DefaultNumbers,.*,55,67,10,1/);
});

test('saves before restarting in another language', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await page.mouse.click(700, 125);
  await page.keyboard.type('Changed: ');
  await app.menu('View', 'Language');
  await page.locator('select:visible').last().selectOption({ label: 'Deutsch' });
  await page.getByRole('button', { name: 'OK', exact: true }).last().click();
  await page.getByRole('button', { name: 'Yes', exact: true }).last().click(); // restart
  await expect(page.getByText('Do you want to save changes')).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Yes', exact: true }).last().click();
  expect(readFileSync(await (await download).path(), 'utf8')).toContain('Changed: ');
  await expect(page.getByText('Datei', { exact: true })).toBeVisible({ timeout: 25000 });
  await page.waitForTimeout(1000);
  // Also wxWidgets' own texts, in full
  await page.getByText('Datei', { exact: true }).click();
  await page.locator('.wx-menu-popup div:not(:has(div))', { hasText: /export/i }).first().click();
  await expect(page.getByRole('button', { name: 'Abbrechen' })).toBeVisible();
  expect(await page.locator('button:visible').evaluateAll((all) => all.filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.textContent))).toEqual([]);
  app.log.length = 0; // Firefox reports threads which end with the page
});

test('pastes what another program copied', async ({ app }) => {
  const { page, context } = app;
  await openScript(app);
  await page.mouse.click(400, 250);
  await page.keyboard.press('ControlOrMeta+c'); // a line, inside Aegisub
  await page.waitForTimeout(500);
  const other = await context.newPage();
  await other.setContent('<textarea>From elsewhere</textarea>');
  await other.locator('textarea').selectText();
  await other.keyboard.press('ControlOrMeta+c');
  await other.close();
  await page.bringToFront();
  await page.mouse.click(700, 125);
  await page.keyboard.press('Home');
  await page.keyboard.press('ControlOrMeta+v');
  await expect.poll(async () => events(await app.save()).join()).toContain(',,From elsewhere');
  app.log.length = 0; // Chromium does not allow Aegisub to copy here, which makes this harder
});

test('sets a hotkey of a single key', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await app.menu('View', 'Options');
  await page.waitForTimeout(500);
  await expect(page.getByRole('button', { name: 'Restore Defaults' })).toBeVisible();
  const tree = await page.locator('.window-titlebar').last().boundingBox();
  await page.mouse.click(tree.x + 60, tree.y + 160);
  await page.waitForTimeout(500);
  await page.mouse.click(tree.x + 175, tree.y + 121); // Always
  await page.getByRole('button', { name: 'New', exact: true }).last().click();
  const field = () => page.evaluate(() => document.activeElement.value);
  await expect.poll(field).toBe('');
  for (const [key, name] of [['j', 'J'], ['Control+Alt+k', 'Ctrl-Alt-K'], ['Insert', 'Insert'], ['Control+a', 'Ctrl-A'], ['j', 'J']]) {
    await page.keyboard.press(key);
    await expect.poll(field).toBe(name);
  }
  await page.screenshot({ path: test.info().outputPath('hotkeys.png') });
});

test('a dropped file opens in the window in front', async ({ app }) => {
  const { page } = app;
  await app.menu('File', 'New Window');
  await expect(page.locator('.window-titlebar')).toHaveCount(1);
  await page.waitForTimeout(500);
  await app.drop(media('script.ass'));
  await expect(page.locator('.window-titlebar-text')).toContainText('script.ass');
  expect(await page.title()).not.toContain('script.ass');
});

test('describes the export filter which is selected', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await app.menu('File', 'Export');
  const row = page.locator('[data-wx-check-list] > div', { hasText: 'Clean Tags' });
  await row.locator('span').click();
  await expect(row.locator('input')).not.toBeChecked();
  await expect.poll(() => page.locator('textarea.wx-dom-control:visible').last().inputValue()).toMatch(/tags/i);
  const order = () => page.locator('[data-wx-check-list] > div').allTextContents();
  const before = (await order()).indexOf('Clean Tags');
  await page.getByRole('button', { name: 'Move Down' }).click();
  await expect.poll(async () => (await order()).indexOf('Clean Tags')).toBe(before + 1);
  expect(await page.locator('[data-wx-check-list] input:checked').count()).toBe(0);
});

test('asks where to save an autosaved script', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await app.menu('File', 'Open Autosaved');
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(() => page.title()).toContain('ORIGINAL');
  await page.mouse.click(700, 125);
  await page.keyboard.type('x');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.locator('.window-titlebar:visible')).toHaveCount(1);
  await expect(page.locator('input:visible').last()).toHaveValue(/ORIGINAL/);
});

test('closes a second window', async ({ app }) => {
  const { page } = app;
  await app.menu('File', 'New Window');
  const close = page.locator('.window-titlebar-close:visible');
  await expect(close).toHaveCount(1);
  await close.click();
  await expect(close).toHaveCount(0);
  await page.waitForTimeout(1000);
  await app.menu('Timing', 'Shift Times');
  await expect(close).toHaveCount(1);
});

test('a dialog keeps the keyboard when its focused button is disabled', async ({ app }) => {
  const { page } = app;
  const windows = () => page.locator('.window-titlebar-close:visible').count();
  await openScript(app);
  await app.menu('File', 'Fonts Collector');
  await page.getByRole('button', { name: 'Start!' }).click();
  await page.waitForTimeout(1500);
  await page.keyboard.press('Escape');
  await expect.poll(windows).toBe(0);
});

test('lays out and colours controls as asked', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await page.mouse.click(400, 229); // a line without an actor
  await page.waitForTimeout(300);
  const colour = (value) => page.evaluate((value) => getComputedStyle([...document.querySelectorAll('input')].find((e) => e.value === value)).color, value);
  expect(await colour('Actor')).not.toBe(await colour('0:00:01.00')); // only a hint
  await page.mouse.click(461, 58);
  await page.waitForTimeout(700);
  const at = async (label) => (await page.locator('.wx-radio-items label', { hasText: new RegExp('^' + label + '$') }).boundingBox());
  const [seven, nine, one] = [await at('7'), await at('9'), await at('1')];
  expect(nine.y).toBe(seven.y);
  expect(nine.x).toBeGreaterThan(seven.x);
  expect(one.x).toBe(seven.x);
  expect(one.y).toBeGreaterThan(seven.y);
});

test('keeps settings across a reload', async ({ app }) => {
  const { page } = app;
  const config = () => page.evaluate(() => {
    Module._aegisub_flush_settings();
    return JSON.parse(FS.readFile('/home/web_user/.config/aegisub/config.json', { encoding: 'utf8' }));
  });
  await app.menu('View', 'Options');
  await page.getByText('Show main toolbar').click();
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await page.waitForTimeout(500);
  const before = await config();
  expect(before.App['Show Toolbar']).toBe(false);
  expect(app.problems()).toEqual([]);
  await page.reload();
  await app.ready();
  app.log.length = 0; // Firefox reports the old page's workers being stopped
  await page.waitForTimeout(1000);
  expect((await config()).App['Show Toolbar']).toBe(false);
});

test('opens the main dialogs', async ({ app }) => {
  await openScript(app);
  const tabIcon = () => app.page.evaluate(() => [...document.querySelectorAll('link[rel*=icon]')].map((l) => l.href).join());
  const icon = await tabIcon();
  for (const [menu, item] of [['Subtitle', 'Styles Manager'], ['Subtitle', 'Spell Checker'], ['Edit', 'Find...'], ['File', 'Export'], ['File', 'Fonts Collector'],
    ['Timing', 'Shift Times'], ['Timing', 'Timing Post-Processor'], ['Help', 'About']]) {
    const windows = () => app.page.locator('.window-titlebar-close:visible').count();
    await app.menu(menu, item);
    await expect.poll(windows, item).toBeGreaterThan(0);
    expect(await tabIcon(), item).toBe(icon);
    while (await windows()) {
      await app.page.locator('.window-titlebar-close:visible').last().click();
      await app.page.waitForTimeout(300);
    }
  }
});

// These start the app differently, so they don't use the fixture

test('saves to the original file where the browser allows it', async ({}, info) => {
  test.skip(info.project.name !== 'chromium', 'needs the File System Access API');
  const app = await launch({ nativePickers: true });
  const { page } = app;
  // A file in the origin's private storage has the same interface as one from a picker
  await page.evaluate(async (text) => {
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle('inplace.ass', { create: true });
    const out = await handle.createWritable();
    await out.write(text);
    await out.close();
    window.showOpenFilePicker = async () => [handle];
    window.original = handle;
  }, readFileSync(media('script.ass'), 'utf8'));
  await app.menu('File', 'Open Subtitles...');
  await expect.poll(() => page.title()).toContain('inplace.ass');
  await app.menu('Automation', 'Add edgeblur');
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => page.evaluate(async () => (await original.getFile()).text())).toContain('{\\be1}First line');
  expect(app.problems()).toEqual([]);
  await app.close();
});

test('keeps files of the same name apart', async ({}, info) => {
  test.skip(info.project.name !== 'chromium', 'needs the File System Access API');
  const app = await launch({ nativePickers: true });
  const { page } = app;
  await page.evaluate(async (text) => {
    const root = await navigator.storage.getDirectory();
    window.files = [];
    for (const name of ['a', 'b']) {
      const handle = await (await root.getDirectoryHandle(name, { create: true })).getFileHandle('episode.ass', { create: true });
      const out = await handle.createWritable();
      await out.write(text.replace('First line', name));
      await out.close();
      files.push(handle);
    }
    window.showOpenFilePicker = async () => [files[0]];
  }, readFileSync(media('script.ass'), 'utf8'));
  const contents = (i) => page.evaluate(async (i) => (await files[i].getFile()).text(), i);
  await app.menu('File', 'Open Subtitles...');
  await expect.poll(() => page.title()).toContain('episode.ass');
  await page.evaluate(() => { DataTransferItem.prototype.getAsFileSystemHandle = async () => files[1]; });
  await app.menu('Automation', 'Add edgeblur');
  const second = info.outputPath('episode.ass');
  writeFileSync(second, readFileSync(media('script.ass'), 'utf8').replace('First line', 'b'));
  await app.drop(second);
  await page.getByRole('button', { name: 'Cancel', exact: true }).last().click();
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => contents(0)).toContain('{\\be1}a of the port');
  expect(await contents(1)).toContain(',,b of the port');
  // Saves right after each other
  for (let i = 0; i < 6; ++i) {
    await page.mouse.click(700, 125);
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(String(i));
    await page.keyboard.press('ControlOrMeta+s');
    await page.waitForTimeout(450);
  }
  await expect.poll(() => contents(0)).toMatch(/port tes5\r?\n/);
  expect(app.problems()).toEqual([]);
  await app.close();
});

test('starts in the language of the browser', async ({}, info) => {
  for (const [locale, file] of [['ko', '파일'], ['zh-Hant-TW', '檔案'], ['de-AT', 'Datei']]) {
    const app = await launch({ browser: info.project.name, locale });
    await expect(app.page.locator('.wx-menu-title').first()).toContainText(file);
    await app.close();
  }
});

test('shows every pixel of the video at any display scale', async ({}, info) => {
  for (const deviceScaleFactor of [1, 1.5]) {
    const app = await launch({ browser: info.project.name, deviceScaleFactor });
    await openVideo(app);
    // 50 % of 1280x720
    const canvas = app.page.locator('.gl-canvas');
    const box = await canvas.boundingBox();
    expect(Math.abs(box.width * deviceScaleFactor - 640)).toBeLessThan(2);
    expect(Math.abs(await canvas.evaluate((c) => c.width) - 640)).toBeLessThan(2);
    await app.close();
  }
});

test('uses little memory', async ({ app }) => {
  const threads = () => app.page.evaluate(() => PThread.unusedWorkers.length + Object.keys(PThread.pthreads).length);
  expect(await threads()).toBeLessThan(12);
  await openVideo(app);
  expect(await app.page.evaluate(() => HEAP8.length >> 20)).toBeLessThan(350);
  await app.menu('Video', 'Close Video');
  await app.menu('Audio', 'Close Audio');
  await expect.poll(threads, { timeout: 20000 }).toBeLessThan(12); // the decoder's are gone
});

test('fills the video area on a high resolution display', async ({}, info) => {
  const app = await launch({ browser: info.project.name, deviceScaleFactor: 2 });
  await openVideo(app);
  // The bottom right of the picture is cyan
  const corner = () => app.page.evaluate(() => {
    const canvas = [...document.querySelectorAll('canvas')].find((c) => c.id.startsWith('glcanvas'));
    const gl = canvas.getContext('webgl');
    const p = new Uint8Array(4);
    gl.readPixels(canvas.width - 20, canvas.height - 20, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
    return [...p.slice(0, 3)].map((v) => (v > 128 ? 1 : 0)).join('');
  });
  await expect.poll(corner).toBe('011');
  await app.close();
});

test('says so when a file could not be loaded', async ({ playwright }, info) => {
  const browser = await playwright[info.project.name].launch();
  for (const file of ['data.js', 'aegisub.js', 'aegisub.wasm', 'data.data', 'icudt67l.dat']) {
    const page = await browser.newPage();
    await page.route('**/' + file, (route) => route.fulfill({ status: 404, body: '' }));
    await page.goto(process.env.AEGISUB_URL || 'http://localhost:8421/');
    await expect(page.getByRole('button', { name: 'Try again' }), file).toBeVisible({ timeout: 10000 });
    await page.close();
  }
  await browser.close();
});

test('explains itself when it is embedded in another page', async ({ playwright }, info) => {
  const browser = await playwright[info.project.name].launch();
  const page = await browser.newPage();
  await page.route('http://localhost:8421/embedder', (route) => route.fulfill({
    contentType: 'text/html', body: '<iframe src="http://localhost:8421/" width="900" height="600"></iframe>',
  }));
  await page.goto('http://localhost:8421/embedder');
  const frame = page.frameLocator('iframe');
  await expect(frame.getByText('Open it in its own browser tab')).toBeVisible();
  await expect(frame.getByRole('button', { name: 'Open in a new tab' })).toBeVisible();
  await browser.close();
});

test('Enter in a number field takes what was typed', async ({ app }) => {
  await openScript(app);
  await app.menu('Subtitle', 'Resample Resolution');
  const boxes = app.page.locator('input[type=text]:visible');
  const width = (await boxes.evaluateAll((all) => all.map((e) => e.value))).lastIndexOf('1280');
  await boxes.nth(width).click();
  await app.page.keyboard.press('ControlOrMeta+a');
  await app.page.keyboard.type('1234');
  await app.page.keyboard.press('Enter');
  await expect(app.page.locator('.window-titlebar')).toHaveCount(0);
  expect(await app.save()).toContain('PlayResX: 1234');
});

test('works like other programs on a Mac', async ({ playwright }, info) => {
  const userAgent = info.project.name === 'firefox'
    ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:153.0) Gecko/20100101 Firefox/153.0'
    : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36';
  const app = await launch({ browser: info.project.name, userAgent });
  const { page } = app;
  await openScript(app);
  const text = async () => events(await app.save('Meta+s'))[0].split(',,').pop();
  // Playwright doesn't type with Option held down
  const option = (keys) => page.evaluate(async (keys) => {
    for (const [key, code] of keys) {
      for (const type of ['keydown', 'keypress', 'keyup'])
        document.activeElement.dispatchEvent(new KeyboardEvent(type, { key, code, altKey: true, bubbles: true, cancelable: true, keyCode: 56, charCode: type === 'keypress' ? key.codePointAt(0) : 0 }));
      await new Promise((r) => setTimeout(r, 50));
    }
  }, keys);
  await page.mouse.click(700, 125);
  await page.keyboard.press('Meta+ArrowRight');
  await option([['{', 'Digit8'], ['\\', 'Digit7'], ['}', 'Digit9'], ['€', 'KeyE'], ['ƒ', 'KeyF']]); // German keyboard
  await expect.poll(text).toMatch(/port test\{\\\}€ƒ$/);
  await expect(page.locator('.wx-menu-popup')).toHaveCount(0);
  for (let i = 0; i < 5; ++i) await page.keyboard.press('Backspace');
  await page.keyboard.press('Alt+Backspace');
  await expect.poll(text).toMatch(/of the port $/);
  await page.keyboard.press('Meta+ArrowLeft');
  await page.keyboard.press('Alt+ArrowRight');
  await page.keyboard.type('!');
  await expect.poll(text).toBe('First! line of the port ');
  await page.keyboard.press('Meta+ArrowRight');
  await page.keyboard.press('Meta+Shift+ArrowLeft');
  await page.keyboard.type('new');
  await expect.poll(text).toBe('new');
  await page.keyboard.press('Meta+z');
  await expect.poll(text).not.toBe('new');
  await page.keyboard.press('Meta+Shift+z');
  await expect.poll(text).toBe('new');
  // Ctrl+click
  await page.keyboard.down('Control');
  await page.mouse.click(700, 520);
  await page.keyboard.up('Control');
  await expect(page.locator('.wx-menu-popup')).toContainText('Insert');
  await expect(page.locator('.wx-menu-popup')).toContainText('⇧⌘D');
  await expect(page.locator('.wx-menu-popup')).toContainText('⌘⌫');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Meta+Backspace');
  expect(events(await app.save('Meta+s'))[0]).not.toContain('new');
  // A pinch in Safari
  await openVideo(app);
  const zoom = async () => parseFloat((await inputs(app, /^[\d.]+%$/))[0]);
  const before = await zoom();
  await page.mouse.move(250, 250);
  await page.evaluate(() => {
    const video = document.elementFromPoint(250, 250);
    for (const [type, scale] of [['gesturestart', 1], ['gesturechange', 1.1], ['gesturechange', 1.2], ['gesturechange', 1.31]])
      video.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, clientX: 250, clientY: 250 }));
  });
  await expect.poll(zoom).toBe(before + 12.5);
  expect(app.problems()).toEqual([]);
  await app.close();
});

test('shows videos which are larger than a texture may be', async ({}, info) => {
  const picture = async (limit) => {
    const app = await launch({ browser: info.project.name });
    await app.page.evaluate((limit) => {
      const { prototype } = WebGLRenderingContext;
      const get = prototype.getParameter;
      prototype.getParameter = function (name) { return name === this.MAX_TEXTURE_SIZE ? limit : get.call(this, name); };
      const upload = prototype.texSubImage2D;
      window.uploads = new Set();
      prototype.texSubImage2D = function (...a) { uploads.add(a[4] + 'x' + a[5]); return upload.apply(this, a); };
    }, limit);
    await openVideo(app);
    const pixels = await app.page.evaluate(() => {
      const canvas = [...document.querySelectorAll('canvas')].find((c) => c.id.startsWith('glcanvas'));
      const gl = canvas.getContext('webgl');
      const p = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, p);
      return p.toBase64();
    });
    const uploads = await app.page.evaluate(() => [...window.uploads]);
    await app.close();
    return { pixels: Buffer.from(pixels, 'base64'), uploads };
  };
  const [whole, tiles] = await Promise.all([picture(8192), picture(512)]);
  expect(whole.uploads).toContain('1280x720');
  expect(tiles.uploads).toEqual(expect.arrayContaining(['512x512', '260x210']));
  expect(tiles.uploads).not.toContain('1280x720');
  expect(new Set(whole.pixels).size).toBeGreaterThan(100); // not empty
  const difference = whole.pixels.reduce((most, v, i) => Math.max(most, Math.abs(v - tiles.pixels[i])), 0);
  expect(difference).toBeLessThan(16); // from rounding
});

test('each window shows its own video', async ({ app }) => {
  const { page } = app;
  await page.evaluate(() => {
    window.programs = 0;
    const { prototype } = WebGLRenderingContext;
    const create = prototype.createProgram;
    prototype.createProgram = function () { ++programs; return create.call(this); };
  });
  await openVideo(app);
  await app.menu('File', 'New Window');
  await page.waitForTimeout(500);
  await app.drop(media('script.ass'), media('clip.mkv'));
  await expect.poll(async () => (await inputs(app, / - \d+$/)).length, { timeout: 15000 }).toBe(2);
  await page.waitForTimeout(1500);
  const sizes = [];
  for (const canvas of await page.locator('.gl-canvas').all())
    if ((await canvas.boundingBox())?.width > 100) sizes.push((await canvas.screenshot()).length);
  expect(sizes.length).toBe(2);
  expect(Math.min(...sizes)).toBeGreaterThan(5000); // much less if there is nothing to see
  await page.screenshot({ path: test.info().outputPath('windows.png') });
  expect(await page.evaluate(() => programs)).toBe(2);
});

test('shortcuts work right after pasting', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await page.mouse.click(700, 125);
  await page.evaluate(() => {
    window.left = [];
    window.addEventListener('keydown', (e) => setTimeout(() => { if (!e.defaultPrevented) left.push(e.key); }));
  });
  await page.keyboard.press('ControlOrMeta+v');
  await page.keyboard.press('ControlOrMeta+f');
  await expect(page.locator('.window-titlebar')).toHaveCount(1);
  expect((await page.evaluate(() => left)).filter((k) => k !== 'Control' && k !== 'Meta')).toEqual(['v']);
});

test('waits for the choice of a file', async ({}, info) => {
  const app = await launch({ browser: info.project.name, nativePickers: true });
  const { page } = app;
  await page.evaluate(() => {
    window.asked = 0;
    window.showOpenFilePicker = () => { ++asked; return new Promise((_, reject) => { window.cancel = () => reject(new DOMException('', 'AbortError')); }); };
  });
  await openScript(app);
  await page.mouse.click(700, 125);
  const windows = () => page.locator('.window-titlebar:visible').count();
  await app.menu('File', 'Open Subtitles...');
  await page.keyboard.press('ControlOrMeta+f');
  await page.mouse.click(400, 211, { button: 'right' });
  await page.waitForTimeout(500);
  expect(await windows()).toBe(0);
  await expect(page.locator('.wx-menu-popup')).toHaveCount(0);
  expect(await page.evaluate(() => asked)).toBe(1);
  await page.evaluate(() => cancel());
  await page.waitForTimeout(500);
  await page.keyboard.type('x'); // the editor still has the focus
  expect(events(await app.save())[0]).toContain('x');
  await app.close();
});

test('subtitles of any size can be saved, and opened again right away', async ({ app }, info) => {
  const { page } = app;
  const large = info.outputPath('large.ass');
  writeFileSync(large, readFileSync(media('script.ass'), 'utf8').replace('[Events]', '[Fonts]\nfontname: none.ttf\n' + ('!'.repeat(80) + '\n').repeat(430000) + '\n[Events]'));
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), app.menu('File', 'Open Subtitles...')]);
  await chooser.setFiles(large);
  await expect.poll(() => page.title(), { timeout: 30000 }).toContain('large.ass');
  await app.menu('Automation', 'Add edgeblur');
  const download = page.waitForEvent('download', { timeout: 30000 });
  await page.keyboard.press('ControlOrMeta+s');
  expect(readFileSync(await (await download).path(), 'utf8')).toContain('{\\be1}First line');

  await openScript(app);
  await app.menu('Automation', 'Add edgeblur');
  const saved = page.waitForEvent('download');
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => page.title()).not.toMatch(/^\*/);
  await app.drop(media('script.ass'));
  expect(events(readFileSync(await (await saved).path(), 'utf8'))[0]).toContain('{\\be1}First line');
});

test('a dropped newer version opens after saving the old one', async ({ app }, info) => {
  await openScript(app);
  await app.menu('Automation', 'Add edgeblur');
  const newer = info.outputPath('script.ass');
  writeFileSync(newer, readFileSync(media('script.ass'), 'utf8').replace('First line', 'Newer line'));
  await app.drop(newer);
  const download = app.page.waitForEvent('download');
  await app.page.getByRole('button', { name: 'Yes', exact: true }).click();
  expect(readFileSync(await (await download).path(), 'utf8')).toContain('{\\be1}First line');
  await app.menu('Automation', 'Add edgeblur');
  expect(events(await app.save())[0]).toContain('{\\be1}Newer line');
});

test('scripts are not replaced while one of them runs', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await app.drop(media('dialog.lua'));
  await page.waitForTimeout(1500);
  await app.menu('Automation', 'Dialog test');
  const ok = page.getByRole('button', { name: 'OK', exact: true });
  await expect(ok).toBeVisible();
  await app.drop(media('log.lua'));
  await page.waitForTimeout(1500);
  await ok.click();
  await expect(page.locator('.window-titlebar:visible')).toHaveCount(0);
  await page.waitForTimeout(1500);
  await app.menu('Automation', 'Long log');
  await expect(page.locator('#window-container textarea')).toHaveValue(/line 60/);
});

test('asks before it replaces files in a folder', async ({}, info) => {
  test.skip(info.project.name !== 'chromium', 'needs the File System Access API');
  const app = await launch({ nativePickers: true });
  const { page } = app;
  const script = info.outputPath('attached.ass');
  writeFileSync(script, readFileSync(media('script.ass'), 'utf8').replace('[Events]', '[Graphics]\nfilename: a.jpg\n!!!!\nfilename: b.jpg\n!!!!\n\n[Events]'));
  await app.drop(script);
  await page.evaluate(async () => {
    window.folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('extracted', { create: true });
    const out = await (await folder.getFileHandle('a.jpg', { create: true })).createWritable();
    await out.write('mine');
    await out.close();
    window.showDirectoryPicker = async () => folder;
  });
  const contents = (name) => page.evaluate(async (name) => (await (await folder.getFileHandle(name)).getFile()).text().catch(() => null), name).catch(() => null);
  await app.menu('File', 'Attachments');
  await page.waitForTimeout(500);
  const list = await page.locator('.window-titlebar', { hasText: 'Attachment List' }).boundingBox();
  await page.mouse.click(list.x + 60, list.y + 60);
  await page.keyboard.press('Shift+ArrowDown');
  await page.getByRole('button', { name: 'Extract' }).click();
  await page.getByRole('button', { name: 'No', exact: true }).click();
  await expect.poll(() => contents('b.jpg')).toHaveLength(3);
  expect(await contents('a.jpg')).toBe('mine');
  await app.close();
});

test('Enter in a combo box applies what was typed', async ({ app }) => {
  const { page } = app;
  await openVideo(app);
  const combos = page.locator('[data-wx-combo] input:visible');
  await combos.nth((await combos.evaluateAll((all) => all.map((e) => e.value))).indexOf('50%')).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('75%');
  await page.keyboard.press('Enter');
  await expect.poll(async () => Math.round((await page.locator('.gl-canvas').first().boundingBox()).width / 1280 * 100)).toBe(75);
});

test('shortcuts work with a Russian keyboard', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  // Whether the browser gets to handle the key
  const press = (key, code, modifiers) => page.evaluate(([key, code, modifiers]) => document.activeElement.dispatchEvent(
    new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...modifiers })), [key, code, modifiers]);
  await page.mouse.click(700, 125);
  expect(await press('м', 'KeyV', { ctrlKey: true })).toBe(true); // it sends the paste event then
  await page.evaluate(() => document.activeElement.dispatchEvent(
    Object.assign(new Event('paste', { bubbles: true, cancelable: true }), { clipboardData: { getData: () => 'Вставка' } })));
  await page.waitForTimeout(500);
  expect(events(await app.save())[0]).toContain('Вставка');
  expect(await press('а', 'KeyF', { ctrlKey: true })).toBe(false);
  await expect(page.locator('.window-titlebar:visible')).toContainText('Find');
  await page.waitForTimeout(500);
  for (const [key, code] of [['ф', 'KeyA'], ['с', 'KeyC'], ['ч', 'KeyX'], ['я', 'KeyZ']])
    expect(await press(key, code, { ctrlKey: true })).toBe(true); // selects, copies, ... in the text field
});

test('opens TTXT subtitles', async ({ app }, info) => {
  const file = info.outputPath('test.ttxt');
  writeFileSync(file, '<?xml version="1.0" encoding="UTF-8"?>\n<TextStream version="1.1"><TextStreamHeader/>' +
    '<TextSample sampleTime="00:00:01.000" xml:space="preserve">Größe &amp; more</TextSample><TextSample sampleTime="00:00:02.000" xml:space="preserve"></TextSample></TextStream>');
  await app.drop(file);
  await expect.poll(() => app.page.title()).toContain('test.ttxt');
  await expect.poll(() => app.page.locator('#window-container').innerText().then(() => app.problems())).toEqual([]);
});

test('AltGr types characters, however the browser reports it', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await page.mouse.click(700, 125);
  await page.keyboard.press('End');
  await page.evaluate(async () => {
    for (const modifiers of [{ ctrlKey: true, altKey: true }, { modifierAltGraph: true }]) {
      for (const [key, code] of [['{', 'Digit7'], ['\\', 'Minus'], ['}', 'Digit0'], ['€', 'KeyE']]) {
        for (const type of ['keydown', 'keypress', 'keyup']) {
          const go = document.activeElement.dispatchEvent(new KeyboardEvent(type, { key, code, ...modifiers, bubbles: true, cancelable: true, charCode: type === 'keypress' ? key.codePointAt(0) : 0 }));
          if (type === 'keydown' && !go) break; // no keypress then
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  });
  expect(events(await app.save())[0]).toMatch(/port test\{\\\}€\{\\\}€$/);
});

test('number fields can be copied from and pasted to, and refuse other characters', async ({ app }) => {
  const { page } = app;
  await openScript(app);
  await app.menu('Subtitle', 'Resample Resolution');
  const boxes = page.locator('input[type=text]:visible');
  const width = (await boxes.evaluateAll((all) => all.map((e) => e.value))).lastIndexOf('1280');
  const [from, to] = [boxes.nth(width), boxes.nth(width + 1)];
  await from.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+c');
  await to.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+v');
  await expect(to).toHaveValue('1280');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+x');
  await expect(to).toHaveValue('');
  await page.keyboard.press('Shift+Insert');
  await expect(to).toHaveValue('1280');
  await to.evaluate((e) => e.dispatchEvent(new KeyboardEvent('keydown', { key: '@', code: 'KeyQ', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }))); // AltGr
  await page.keyboard.type('5');
  await expect(to).toHaveValue('12805');
  app.log.length = 0; // an automated Chromium doesn't share the clipboard with other programs
});
