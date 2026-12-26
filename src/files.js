// Connects Aegisub's virtual filesystem to the user's computer.
//
//   /files      what the user opened or saved
//   /folders/N  a folder the user chose as a destination
//   $HOME       settings, autosaves, styles, scripts, fonts: kept in IndexedDB
//
// Aegisub simply reads and writes these paths. Files it changes in /files and
// /folders are noticed by polling and then written back to the original file if
// the browser allows that (Chromium), or offered as a download.
;(function () {
  if (typeof document === 'undefined') return;

  const HOME = '/home/web_user';
  const FONTS = HOME + '/.local/share/fonts';
  const CACHE = HOME + '/.cache';
  const STATE = HOME + '/.local/state/aegisub';
  const MEMORY_LIMIT = 32 << 20; // larger files are read on demand instead of being copied
  const SUBTITLES = /\.(ass|ssa|srt|sub|ttxt|txt)$/i; // may be saved, so these are always copied
  const FONT = /\.(ttf|otf|ttc|otc)$/i;

  const handles = new Map(); // path -> FileSystemFileHandle
  const folders = new Map(); // directory -> FileSystemDirectoryHandle, or null for downloads
  const mounted = new Map(); // path -> File, if it's read on demand
  const known = new Map();   // path -> signature of the contents the user already has
  const pending = new Map(); // path -> signature seen at the previous poll

  const signature = (path) => {
    const st = FS.stat(path);
    return st.size + ':' + Number(st.mtime);
  };
  const exists = (path) => { try { FS.stat(path); return true; } catch { return false; } };
  const list = (dir) => FS.readdir(dir).filter((n) => n !== '.' && n !== '..');
  function* walk(dir) {
    if (!exists(dir)) return;
    for (const name of list(dir)) {
      const path = dir + '/' + name;
      if (mounted.has(path)) continue; // can't change, and may be locked by a thread which is reading
      if ((FS.stat(path).mode & 0o170000) === 0o040000) yield* walk(path);
      else yield path;
    }
  }

  // ---- bringing files in ----

  // The same directory for everything, so that a script finds its video next to it. Only
  // different files of the same name are kept apart, or one would be saved over the other.
  async function pathFor(name, handle, file) {
    name = name.replace(/[/|]/g, '_');
    for (let n = 1; ; ++n) {
      const path = '/files/' + (n > 1 ? n + '/' : '') + name;
      const old = mounted.get(path);
      if (old ? file?.size === old.size && file.lastModified === old.lastModified
        : handle && handles.has(path) ? await handles.get(path).isSameEntry(handle)
          : !file || !exists(path) || !Module._aegisub_is_modified()) { // what is open may be saved first
        FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
        return path;
      }
    }
  }

  async function addFile(file, handle) {
    if (FONT.test(file.name)) {
      const path = FONTS + '/' + file.name;
      const data = await file.arrayBuffer();
      FS.mkdirTree(FONTS);
      FS.writeFile(path, new Uint8Array(data));
      await addFontFace(path, data);
      Module._aegisub_fonts_changed();
      return path;
    }

    // Opening a file again right after saving it: first write out what was saved
    await pollFiles(true);
    if (handle) file = await handle.getFile();
    const path = await pathFor(file.name, handle, file);
    if (mounted.has(path)) return path;
    if (exists(path)) FS.unlink(path);
    if (file.size > MEMORY_LIMIT && !SUBTITLES.test(file.name)) {
      const slash = path.lastIndexOf('/');
      await Module.mountBlob(path.slice(0, slash), path.slice(slash + 1), file);
      mounted.set(path, file);
    } else {
      FS.writeFile(path, new Uint8Array(await file.arrayBuffer()));
      known.set(path, signature(path));
    }
    if (handle) handles.set(path, handle);
    else handles.delete(path);
    return path;
  }

  // Lets the interface show text in the user's fonts as well
  async function addFontFace(path, data) {
    try {
      const family = Module.ccall('aegisub_font_family', 'string', ['string'], [path]);
      if (family) document.fonts.add(await new FontFace(family, data).load());
    } catch (e) {
      console.warn('[aegisub] the browser cannot display this font:', e);
    }
  }

  function chooseWithInput(accept, multiple) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = multiple;
      input.accept = accept.join(',');
      input.addEventListener('change', () => resolve([...input.files]));
      input.addEventListener('cancel', () => resolve([]));
      input.click();
    });
  }

  const cancelled = (e) => {
    if (e.name === 'AbortError') return null;
    throw e;
  };

  Module.filePicker = {
    chooseWithInput,

    // Without the File System Access API a file can only be downloaded, which
    // has no dialog of its own to ask for a name
    hasSave: !!window.showSaveFilePicker,

    async open({ accept, multiple }) {
      if (window.showOpenFilePicker) {
        const options = { multiple };
        if (accept.length) options.types = [{ description: 'Supported files', accept: { 'application/octet-stream': accept } }];
        let chosen;
        try {
          chosen = await window.showOpenFilePicker(options).catch(cancelled);
        } catch (e) { // an extension the browser considers malformed
          chosen = await window.showOpenFilePicker({ multiple }).catch(cancelled);
        }
        if (!chosen) return [];
        return Promise.all(chosen.map(async (h) => addFile(await h.getFile(), h)));
      }
      const files = await chooseWithInput(accept, multiple);
      return Promise.all(files.map((f) => addFile(f)));
    },

    async save({ name, types }) {
      let handle = null;
      if (window.showSaveFilePicker) {
        const options = { suggestedName: name };
        if (types.length) options.types = types.map((t) => ({ description: t.description, accept: { 'application/octet-stream': t.extensions } }));
        try {
          handle = await window.showSaveFilePicker(options).catch(cancelled);
        } catch (e) {
          handle = await window.showSaveFilePicker({ suggestedName: name }).catch(cancelled);
        }
        if (!handle) return [];
        name = handle.name;
      }
      const path = await pathFor(name, handle);
      if (handle) handles.set(path, handle);
      else handles.delete(path);
      known.set(path, exists(path) ? signature(path) : null); // until Aegisub has written it
      return [path];
    },

    async directory() {
      let handle = null;
      if (window.showDirectoryPicker) {
        handle = await window.showDirectoryPicker({ mode: 'readwrite' }).catch(cancelled);
        if (!handle) return [];
      }
      const dir = '/folders/' + (folders.size + 1) + (handle ? '/' + handle.name.replace(/[/|]/g, '_') : '');
      FS.mkdirTree(dir);
      // Aegisub asks before it replaces a file, so it has to see what is there
      if (handle) for await (const [name, entry] of handle) {
        if (entry.kind !== 'file') continue;
        FS.writeFile(dir + '/' + name, '');
        known.set(dir + '/' + name, signature(dir + '/' + name));
      }
      folders.set(dir, handle);
      return [dir];
    },
  };

  // ---- writing files back ----

  async function writeOut(path) {
    const data = FS.readFile(path);
    const name = path.slice(path.lastIndexOf('/') + 1);
    let handle = handles.get(path);
    try {
      if (!handle) {
        for (const [dir, folder] of folders) {
          if (!folder || !path.startsWith(dir + '/')) continue;
          let target = folder;
          const parts = path.slice(dir.length + 1).split('/');
          for (const part of parts.slice(0, -1)) target = await target.getDirectoryHandle(part, { create: true });
          handle = await target.getFileHandle(parts.at(-1), { create: true });
          handles.set(path, handle);
        }
      }
      if (handle) {
        const out = await handle.createWritable();
        await out.write(data);
        await out.close();
        notify('Saved ' + name);
        return;
      }
    } catch (e) {
      console.warn('[aegisub] could not write to the original file, downloading instead:', e);
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data]));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    notify('Downloaded ' + name);
  }

  const notify = (text) => Module.notify?.(text);

  // Files which differ from what the user has: [path, signature]
  function changedFiles() {
    const changed = [];
    for (const root of ['/files', '/folders']) {
      for (const path of walk(root)) {
        const now = signature(path);
        if (known.get(path) === now) pending.delete(path);
        else changed.push([path, now]);
      }
    }
    return changed;
  }

  let polling = null;
  // finished: nothing is being written any more
  async function pollFiles(finished) {
    if (polling && !finished) return;
    await polling;
    polling = (async () => {
      for (const [path, now] of changedFiles()) {
        // Only once it has stopped changing
        if (!finished && pending.get(path) !== now) { pending.set(path, now); continue; }
        pending.delete(path);
        known.set(path, now);
        await writeOut(path);
      }
    })();
    await polling.finally(() => { polling = null; });
  }

  // ---- settings and autosaves ----

  const request = (r) => new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  let db;
  const stored = new Map(); // path -> signature

  async function restoreHome() {
    const open = indexedDB.open('aegisub', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('files');
    db = await request(open);
    const store = db.transaction('files').objectStore('files');
    const [paths, contents] = await Promise.all([request(store.getAllKeys()), request(store.getAll())]);
    paths.forEach((path, i) => {
      if (path === STATE + '/mru.json') contents[i] = withoutMissingFiles(contents[i]);
      FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
      FS.writeFile(path, contents[i]);
      stored.set(path, signature(path));
      if (path.startsWith(FONTS)) addFontFace(path, contents[i]);
    });
  }

  // What was opened in an earlier session isn't there any more
  function withoutMissingFiles(data) {
    const mru = JSON.parse(new TextDecoder().decode(data));
    for (const key of ['Audio', 'Keyframes', 'Subtitle', 'Timecodes', 'Video'])
      if (mru[key]) mru[key] = mru[key].filter((path) => !path.startsWith('/files/'));
    return new TextEncoder().encode(JSON.stringify(mru));
  }

  function saveSettings() {
    Module._aegisub_flush_settings();
    storeHome();
  }

  // DependencyControl comes with the page, but lives with the user's own scripts so
  // that it can update itself. Only done once: whoever removes it means it.
  function installDependencyControl() {
    const done = STATE + '/depctrl-installed';
    const target = HOME + '/.config/aegisub/automation';
    if (exists(done)) return;
    if (!exists(target + '/include/l0/DependencyControl.moon')) {
      const source = '/usr/share/aegisub/depctrl';
      for (const path of walk(source)) {
        const to = target + path.slice(source.length);
        FS.mkdirTree(to.slice(0, to.lastIndexOf('/')));
        FS.writeFile(to, FS.readFile(path));
      }
    }
    FS.mkdirTree(STATE);
    FS.writeFile(done, '');
  }

  function storeHome() {
    if (!db) return;
    const changed = [];
    const gone = new Set(stored.keys());
    try {
      for (const path of walk(HOME)) {
        if (path.startsWith(CACHE) || path.startsWith(STATE + '/log/')) continue;
        gone.delete(path);
        const now = signature(path);
        if (stored.get(path) !== now) changed.push([path, now, FS.readFile(path)]);
      }
    } catch (e) {
      if (e.name === 'ErrnoError') return; // a file was deleted meanwhile, the next time will do
      throw e;
    }
    if (!changed.length && !gone.size) return;
    const tx = db.transaction('files', 'readwrite');
    const store = tx.objectStore('files');
    for (const [path, , data] of changed) store.put(data, path);
    for (const path of gone) store.delete(path);
    tx.oncomplete = () => {
      for (const [path, now] of changed) stored.set(path, now);
      for (const path of gone) stored.delete(path);
    };
    tx.onabort = () => {
      console.error('[aegisub] storing settings failed:', tx.error);
      notify('Settings could not be stored in this browser');
    };
  }

  // ---- startup ----

  const locale = new Intl.Locale(navigator.language || 'en-US').maximize(); // adds the usual country
  (Module.preRun = [].concat(Module.preRun || [])).push(() => {
    Object.assign(ENV, {
      HOME, LANG: locale.language + '_' + locale.region + '.UTF-8',
      FONTCONFIG_FILE: '/etc/fonts/fonts.conf',
    });
  });

  // The filesystem can only be used once the runtime is up, and main() needs the
  // settings, so it's started from here rather than automatically.
  Module.noInitialRun = true;

  const icuData = fetch(Module.locateFile('icudt67l.dat')).then((r) => {
    if (!r.ok) throw new Error('icudt67l.dat: ' + r.status);
    return r.arrayBuffer();
  });

  const start = Module.onRuntimeInitialized;
  Module.onRuntimeInitialized = async () => {
    __wxScheduler.install();
    Module.threads.start();
    // They are in the filesystem now
    wasmFSPreloadedFiles[0].fileData.buffer.transfer(0);
    wasmFSPreloadedFiles.length = 0;
    for (const dir of ['/files', '/folders', '/tmp', FONTS, CACHE]) FS.mkdirTree(dir);
    await restoreHome().catch((e) => console.error('[aegisub] stored settings are not available:', e));
    installDependencyControl();
    const icu = await icuData;
    const icuAddress = Module._malloc(icu.byteLength);
    HEAPU8.set(new Uint8Array(icu), icuAddress);
    icu.transfer(0); // frees it right away
    Module._aegisub_use_icu_data(icuAddress);
    start?.();
    Module.callMain([]);
    Module.fonts.start().catch((e) => console.warn('[aegisub] installed fonts are not available:', e));
    setInterval(() => pollFiles().catch((e) => console.error('[aegisub] saving failed:', e)), 400);
    setInterval(storeHome, 2000);
    setInterval(saveSettings, 15000);
    document.addEventListener('visibilitychange', () => { if (document.hidden) saveSettings(); });
    window.addEventListener('pagehide', saveSettings);
  };

  Module.restart = async () => {
    storeHome();
    Module.restarting = true;
    await pollFiles(true).catch((e) => console.error('[aegisub] saving failed:', e));
    // Give IndexedDB and downloads the chance to finish
    setTimeout(() => location.reload(), 500);
  };

  window.addEventListener('beforeunload', (e) => {
    if (!Module._aegisub_is_modified) return; // still loading
    saveSettings();
    if (Module.restarting) return;
    if (Module._aegisub_is_modified()) e.preventDefault();
    // Saved just now
    if (polling || changedFiles().length) {
      pollFiles(true);
      e.preventDefault();
    }
  });

  // ---- drag and drop ----

  // Everything in a dropped folder, as { path, blob }
  async function filesBelow(folder) {
    const found = [];
    const reader = folder.createReader();
    for (;;) {
      // A call returns only some of the entries; an empty result marks the end
      const entries = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!entries.length) return found;
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (entry.isDirectory) found.push(...await filesBelow(entry));
        else found.push({ path: entry.fullPath, blob: await new Promise((resolve, reject) => entry.file(resolve, reject)) });
      }
    }
  }

  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  const drag = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    document.body.classList.toggle('dropping', e.type === 'dragover');
  };
  window.addEventListener('dragenter', drag, true);
  window.addEventListener('dragover', drag, true);
  window.addEventListener('dragleave', drag, true);
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    drag(e);
    const items = [...e.dataTransfer.items].filter((i) => i.kind === 'file').map((i) => ({
      file: i.getAsFile(), // all of these have to be requested before the event ends
      entry: i.webkitGetAsEntry?.(),
      handle: i.getAsFileSystemHandle?.().catch(() => null),
    }));
    try {
      const paths = [];
      const scripts = [];
      for (const { file, entry, handle } of items) {
        if (entry?.isDirectory) scripts.push(...await filesBelow(entry));
        else if (file && Module.scripts.accepts(file.name)) scripts.push({ path: file.name, blob: file });
        else if (file) paths.push(await addFile(file, await handle));
      }
      if (scripts.length) {
        const install = () => Module.scripts.install(scripts).catch(Module.scripts.failed);
        // There may be scripts in it which the user doesn't know of
        if (items.some(({ file, entry }) => entry?.isDirectory || /\.zip$/i.test(file?.name)))
          Module.ask('Install automation scripts from it? They run whenever Aegisub starts and can do anything Aegisub can.', 'Install', install, () => { });
        else await install();
      }
      const fonts = paths.filter((p) => FONT.test(p));
      if (fonts.length) notify(fonts.length === 1 ? 'Font added' : fonts.length + ' fonts added');
      const others = paths.filter((p) => !FONT.test(p));
      if (others.length) Module.ccall('aegisub_open_files', null, ['string'], [others.join('|')]);
    } catch (err) {
      console.error('[aegisub] could not open the dropped files:', err);
      notify('Could not open the dropped files');
    }
  }, true);
})();
