// Page around Aegisub: checks the browser, shows progress, and starts the app.
(function () {
  const status = document.getElementById('status');
  const text = status.querySelector('p');
  const bar = status.querySelector('progress');
  const toast = document.getElementById('toast');
  const question = document.getElementById('question');

  function show(message, action, run) {
    status.hidden = false;
    bar.hidden = true;
    text.textContent = message;
    status.querySelector('button')?.remove();
    if (action) {
      const button = document.createElement('button');
      button.textContent = action;
      button.onclick = run;
      status.append(button);
    }
  }

  // SharedArrayBuffer is only available with these two headers. Where the server
  // doesn't send them (static hosting), a service worker adds them.
  if (!window.crossOriginIsolated) {
    // Inside another page, that page would have to be isolated as well
    if (window !== window.top) {
      return show('Aegisub can’t run embedded in another page or a preview pane. Open it in its own browser tab.',
        'Open in a new tab', () => window.open(location.href, '_blank', 'noopener'));
    }
    if (!window.isSecureContext) {
      return show('Aegisub needs a secure connection. Open it over https, or at http://localhost if it runs on this computer.');
    }
    if (navigator.serviceWorker && !sessionStorage.isolationTried) {
      sessionStorage.isolationTried = '1';
      navigator.serviceWorker.register('isolation.js').then(() => navigator.serviceWorker.ready).catch(() => { }).then(() => location.reload());
      return;
    }
    // Forget the attempt, so that reloading tries again
    delete sessionStorage.isolationTried;
    return show('The server has to send the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp, '
      + 'and adding them from the browser did not work.', 'Try again', () => location.reload());
  }
  delete sessionStorage.isolationTried;
  if (!WebAssembly.Suspending) {
    return show('This browser is too old for Aegisub. It needs WebAssembly JSPI, which Chrome and Edge have since version 137, Firefox since 153 and Safari since 27.');
  }

  const canvas = document.createElement('canvas');
  canvas.id = 'canvas';
  canvas.style.width = innerWidth + 'px';
  canvas.style.height = innerHeight + 'px';
  canvas.oncontextmenu = (e) => e.preventDefault();
  document.getElementById('main-window').append(canvas);

  question.addEventListener('mousedown', (e) => e.preventDefault()); // keeps the focus

  // Each version has a folder of its own (package.sh). So browsers may keep the files for
  // good (_headers), and never get a mixture while a new version is being uploaded.
  const folder = document.currentScript.src.replace(/[^/]*$/, '');

  let toastTimer;
  window.Module = {
    canvas,
    locateFile: (name) => folder + name,
    // Automation scripts download from other sites, which have to allow it. GitHub
    // does for repositories, but not for release files. To make those work, set
    // this to a proxy; the encoded address is appended: 'https://example.com/fetch?url='
    downloadProxy: '',
    print: (...a) => console.log(...a),
    printErr: (...a) => console.warn(...a),
    notify(message) {
      toast.textContent = message;
      toast.classList.add('shown');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toast.classList.remove('shown'), 3000);
    },
    // A question which can be ignored
    ask(message, action, run, dismiss) {
      question.querySelector('span').textContent = message;
      const [yes, no] = question.querySelectorAll('button');
      yes.textContent = action;
      yes.onclick = () => { question.hidden = true; run(); };
      no.onclick = () => { question.hidden = true; dismiss(); };
      question.hidden = false;
    },
    setStatus(s) {
      const m = /\((\d+(?:\.\d+)?)\/(\d+)\)/.exec(s);
      if (m) bar.value = m[1] / m[2];
      else bar.removeAttribute('value');
    },
    onRuntimeInitialized() {
      // The first window can take some seconds more on a slow computer
      new MutationObserver((_, observer) => { status.hidden = true; observer.disconnect(); })
        .observe(document.getElementById('window-container'), { childList: true });
    },
    onExit() { show('Aegisub was closed.', 'Start again', () => location.reload()); },
    onAbort(why) {
      console.error('[aegisub] aborted:', why);
      if (!status.hidden) return failed();
      show('Aegisub has crashed. Your work up to the last autosave is available after a restart under File › Open Autosaved File.', 'Restart', () => { Module.restarting = true; location.reload(); });
    },
  };

  // Files can be missing for a minute while a new version is being uploaded
  const failed = () => {
    if (!status.hidden) show('Loading Aegisub failed. Check the connection, or try again in a minute.', 'Try again', () => location.reload());
  };
  window.addEventListener('unhandledrejection', failed);

  for (const src of ['data.js', 'aegisub.js']) {
    const script = document.createElement('script');
    script.src = Module.locateFile(src);
    script.async = false; // keep the order
    script.onerror = failed;
    document.body.append(script);
  }
})();
