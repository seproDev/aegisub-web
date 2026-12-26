// Installs automation scripts into the user's automation folder, from single
// files, zip archives (as GitHub and script authors provide them) or folders.
;(function () {
  if (typeof document === 'undefined') return;

  const AUTOMATION = '/home/web_user/.config/aegisub/automation';
  const SCRIPT = /\.(lua|moon)$/i;
  const NATIVE = /\.(so|dll|dylib)$/i;
  const decode = (data) => new TextDecoder().decode(data);

  // Reads the entries of a zip archive as { path, data }
  async function unzip(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer);
    let end = bytes.length - 22; // the end record is followed by a comment of unknown length
    while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) --end;
    if (end < 0) throw new Error('not a zip archive');

    const entries = [];
    let at = view.getUint32(end + 16, true);
    for (let i = view.getUint16(end + 10, true); i > 0; --i) {
      if (view.getUint32(at, true) !== 0x02014b50) throw new Error('damaged zip archive');
      const method = view.getUint16(at + 10, true);
      const size = view.getUint32(at + 20, true);
      const nameLength = view.getUint16(at + 28, true);
      const local = view.getUint32(at + 42, true);
      const path = decode(bytes.subarray(at + 46, at + 46 + nameLength));
      at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
      if (path.endsWith('/')) continue;

      // The local header has its own, possibly different, extra field
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      let data = bytes.subarray(start, start + size);
      if (method === 8) {
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        data = new Uint8Array(await new Response(stream).arrayBuffer());
      } else if (method !== 0) {
        throw new Error('unsupported compression in zip archive');
      }
      entries.push({ path, data });
    }
    return entries;
  }

  const folderOf = (path) => path.slice(0, path.lastIndexOf('/') + 1);

  // A module has to be where require looks for it. Usually it tells its name; if
  // not, assume it belongs with those from the same folder which do.
  function moduleFolders(entries) {
    const folders = new Map();
    for (const { path, data } of entries) {
      if (!SCRIPT.test(path)) continue;
      const module = /\bmoduleName\s*[:=]\s*["']([\w.-]+)\.[\w-]+["']/.exec(decode(data));
      if (module) folders.set(folderOf(path), module[1].replace(/\./g, '/') + '/');
    }
    return folders;
  }

  // Where a file belongs below the automation folder, or null to leave it out
  function destination(path, data, folders) {
    const parts = path.split(/[/\\]/).filter((p) => p && p !== '.');
    const name = parts.at(-1);
    if (!name || parts.includes('..') || NATIVE.test(name) || name.startsWith('.')) return null;
    if (parts.slice(0, -1).some((p) => /^(tests?|\..*|__MACOSX)$/i.test(p)) || /^test\.(lua|moon)$/i.test(name)) return null;

    // The usual layouts: automation/autoload + include, or macros + modules in repositories
    const folder = parts.slice(0, -1).findIndex((p) => /^(autoload|macros|include|modules)$/i.test(p));
    if (folder >= 0) {
      const kind = /^(autoload|macros)$/i.test(parts[folder]) ? 'autoload' : 'include';
      const rest = parts.slice(folder + 1);
      // Aegisub only looks for macros directly in autoload
      if (kind === 'include' || rest.length === 1) return kind + '/' + rest.join('/');
      return SCRIPT.test(name) ? null : kind + '/' + rest.join('/');
    }

    if (!SCRIPT.test(name)) return null;
    const source = decode(data);
    if (/^\s*(export\s+|_G\.)?script_name\s*=/m.test(source) || /\bregister_?(macros?|filter)\b/i.test(source)) return 'autoload/' + name;
    const module = /\bmoduleName\s*[:=]\s*["']([\w.-]+)["']/.exec(source);
    if (module) return 'include/' + module[1].replace(/\./g, '/') + name.slice(name.lastIndexOf('.'));
    return 'include/' + (folders.get(folderOf(path)) || '') + name;
  }

  // entries: [{ path, data: Uint8Array, or blob }]. Returns what was installed.
  async function install(entries) {
    const macros = [];
    const modules = [];
    const folders = moduleFolders(entries);
    for (const { path, data, blob } of entries) {
      const target = destination(path, data, folders);
      if (!target) continue;
      const full = AUTOMATION + '/' + target;
      FS.mkdirTree(full.slice(0, full.lastIndexOf('/')));
      FS.writeFile(full, data || new Uint8Array(await blob.arrayBuffer()));
      if (SCRIPT.test(target)) (target.startsWith('autoload/') ? macros : modules).push(target);
    }
    return { macros, modules };
  }

  const count = (n, what) => n + ' ' + what + (n === 1 ? '' : 's');

  Module.scripts = {
    accepts: (name) => SCRIPT.test(name) || /\.zip$/i.test(name),

    // files: [{ path, blob }]
    async install(files) {
      const entries = [];
      for (const { path, blob } of files) {
        if (/\.zip$/i.test(path)) entries.push(...await unzip(blob));
        else entries.push({ path, blob, data: SCRIPT.test(path) && new Uint8Array(await blob.arrayBuffer()) });
      }
      // Not while one of them is running
      while (Module._aegisub_is_busy()) await new Promise((resolve) => setTimeout(resolve, 300));
      const { macros, modules } = await install(entries);
      if (!macros.length && !modules.length) {
        Module.notify?.('No automation scripts found');
        return;
      }
      Module._aegisub_reload_scripts();
      const parts = [];
      if (macros.length) parts.push(count(macros.length, 'macro'));
      if (modules.length) parts.push(count(modules.length, 'module'));
      Module.notify?.('Installed ' + parts.join(' and '));
    },

    // Called by the Automation Manager
    choose() {
      Module.filePicker.chooseWithInput(['.lua', '.moon', '.zip'], true).then((files) =>
        files.length && Module.scripts.install(files.map((f) => ({ path: f.name, blob: f })))).catch(Module.scripts.failed);
    },

    failed(e) {
      console.error('[aegisub] installing scripts failed:', e);
      Module.notify?.('Installing the scripts failed: ' + e.message);
    },
  };
})();
