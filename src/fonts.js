// Lets subtitles use the fonts installed on the computer. Chromium offers them
// once the user agrees; other browsers don't.
//
// Only their names are known at first. The files appear in DIR when a script needs
// them, until the page is closed. They are read from the browser bit by bit.
;(function () {
  if (typeof document === 'undefined') return;

  const DIR = '/tmp/installed-fonts'; // also in fonts.conf
  const DECLINED = 'aegisub-installed-fonts-declined';
  // The built-in fonts look the same or were meant to be replaced anyway
  const REPLACED = /^(arial|helvetica|times new roman|courier new|sans|sans-serif|serif|monospace)$/;
  // Found by libass if the script's own font lacks a character. The first one there is gets used.
  const JAPANESE = ['Noto Sans CJK JP', 'Noto Sans JP', 'Yu Gothic', 'Meiryo', 'Hiragino Sans', 'MS Gothic', 'IPAGothic', 'Droid Sans Fallback'];
  const WRITING = {
    Hiragana: JAPANESE,
    Katakana: JAPANESE,
    Han: ['Noto Sans CJK SC', 'Noto Sans SC', 'Microsoft YaHei', 'Hiragino Sans GB', 'Source Han Sans SC', 'SimHei', 'Noto Sans CJK JP', 'Droid Sans Fallback'],
    Hangul: ['Noto Sans CJK KR', 'Noto Sans KR', 'Malgun Gothic', 'Apple SD Gothic Neo', 'NanumGothic', 'Noto Sans CJK JP'],
    Arabic: ['Segoe UI', 'Geeza Pro', 'DejaVu Sans'],
    Hebrew: ['Segoe UI', 'Arial Hebrew', 'DejaVu Sans'],
    Thai: ['Leelawadee UI', 'Thonburi', 'Loma'],
    Devanagari: ['Nirmala UI', 'Kohinoor Devanagari', 'Lohit Devanagari'],
    'Symbols 2': ['Noto Sans Symbols2', 'Segoe UI Symbol', 'Apple Symbols', 'DejaVu Sans'],
  };
  // The names are ICU's, and mostly also those of the fonts
  const fontsFor = (writing) => ['Noto Sans ' + writing, ...(WRITING[writing] || ['Nirmala UI', writing + ' Sangam MN', 'Segoe UI'])];
  const PLAIN = /^(regular|normal|book|roman|medium|bold|italic|oblique|bold italic|bold oblique)$/i;

  let installed = null; // FontData[], once allowed
  const provided = new Map(); // font, or hash of a file -> promise of the number of files it added
  const reported = new Set();
  const undrawable = new Set();
  let typed = 0; // when the last key was pressed
  document.addEventListener('keydown', () => { typed = Date.now(); }, true);

  // Faces with this family name, or the name of a single style as Windows programs use it
  function find(name) {
    name = name.toLowerCase();
    const family = installed.filter((f) => f.family.toLowerCase() === name);
    if (family.length > 12) return family.filter((f) => PLAIN.test(f.style)); // dozens of weights and widths
    if (family.length) return family;
    return installed.filter((f) => f.postscriptName.toLowerCase() === name ||
      f.fullName.toLowerCase().replace(/( (regular|bold|italic|oblique))+$/, '') === name || f.fullName.toLowerCase() === name);
  }

  const once = (key, make) => {
    if (!provided.has(key)) provided.set(key, make());
    return provided.get(key);
  };

  // Apple's newest fonts, such as PingFang SC, have shapes only macOS can draw
  function drawable(start) {
    const v = new DataView(start);
    const base = v.getUint32(0) === 0x74746366 ? v.getUint32(12) : 0; // first font of a collection
    if (base + 12 + 16 * 64 > start.byteLength) return true; // can't tell
    const tables = Array.from({ length: Math.min(64, v.getUint16(base + 4)) }, (_, i) => v.getUint32(base + 12 + 16 * i));
    return !tables.includes(0x6876676c) || tables.includes(0x676c7966) || tables.includes(0x43464620); // hvgl, glyf, CFF
  }

  async function mount(face) {
    const blob = await face.blob();
    // Several faces can come from the same file. It starts with checksums of all its parts.
    const start = await blob.slice(0, 1 << 16).arrayBuffer();
    const hash = blob.size + '-' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-1', start)).slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
    return once(hash, async () => {
      if (!drawable(start)) {
        undrawable.add(face.family);
        return 0;
      }
      const type = { 0x4f54544f: '.otf', 0x74746366: '.ttc' }[new DataView(start).getUint32(0)] || '.ttf';
      // Fontconfig reads all fonts of a directory again when one was added, so each gets its own
      const dir = DIR + '/' + hash;
      FS.mkdirTree(dir);
      await Module.mountBlob(dir, face.postscriptName.replace(/[^\w.-]/g, '_') + type, blob);
      return 1;
    });
  }

  // Returns the number of files which were added for it
  function provide(name) {
    let faces = [];
    if (name.startsWith('writing:')) {
      for (const candidate of fontsFor(name.slice(8))) {
        if (Module.ccall('aegisub_has_font', 'number', ['string'], [candidate])) return 0;
        faces = find(candidate).sort((a, b) => /^(regular|normal|book)$/i.test(b.style) - /^(regular|normal|book)$/i.test(a.style)).slice(0, 1);
        if (faces.length) break;
      }
    } else {
      faces = find(name);
    }
    return Promise.all(faces.map((f) => once(f, () => mount(f).catch((e) => {
      console.warn('[aegisub] could not read the font ' + f.fullName + ':', e);
      return 0;
    })))).then((added) => added.reduce((a, b) => a + b, 0));
  }

  function reportMissing(names) {
    if (Date.now() - typed < 1000) return; // probably an unfinished name
    names = names.filter((n) => !n.startsWith('writing:') && !REPLACED.test(n.toLowerCase()) && !reported.has(n) &&
      !Module.ccall('aegisub_has_font', 'number', ['string'], [n]));
    if (!names.length) return;
    names.forEach((n) => reported.add(n));
    const apple = names.filter((n) => undrawable.has(n));
    if (apple.length) return Module.notify('Only macOS itself can display this font: ' + apple.join(', ') + '. Aegisub uses another one instead.');
    const list = names.slice(0, 3).join(', ') + (names.length > 3 ? ' and ' + (names.length - 3) + ' more' : '');
    if (window.queryLocalFonts && !installed) offer('The script uses fonts which are not built in: ' + list + '.');
    else Module.notify('Missing fonts: ' + list + '. Drop their files on the page to use them.');
  }

  function offer(text) {
    Module.ask(text, 'Use installed fonts', async () => {
      localStorage.removeItem(DECLINED);
      await list().catch((e) => {
        console.warn('[aegisub] installed fonts are not available:', e);
        Module.notify('The browser does not allow using the installed fonts');
      });
    }, () => localStorage.setItem(DECLINED, '1'));
  }

  async function list() {
    installed = await queryLocalFonts();
    const families = [...new Set(installed.map((f) => f.family))];
    reported.clear();
    Module.ccall('aegisub_fonts_installed', null, ['string'], [families.map((f) => f + '\n').join('')]);
  }

  Module.fonts = {
    async request(names, report) {
      names = names.filter(Boolean);
      let added = 0;
      if (installed) for (const name of names) added += await provide(name);
      // After the fonts which were added were noticed
      if (report) setTimeout(() => reportMissing(names), 0);
      return added;
    },

    async start() {
      if (!window.queryLocalFonts) return;
      const { state } = await navigator.permissions.query({ name: 'local-fonts' });
      if (state === 'granted') await list();
      else if (state === 'prompt' && !localStorage.getItem(DECLINED)) offer('Aegisub can use the fonts installed on this computer.');
    },
  };
})();
