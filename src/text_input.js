// Text which doesn't come from single keys: input methods for Japanese or Chinese,
// dead keys, emoji pickers, dictation. Browsers only offer these to an editable
// element, and the subtitle editor is drawn on a canvas. So while it has the focus,
// this element has the browser's, and hands over what it is given.
;(function () {
  if (typeof document === 'undefined') return;

  const field = document.createElement('textarea');
  field.dataset.wxCanvasText = '1'; // its keys go to the editor, see app.cpp
  field.autocomplete = 'off';
  field.spellcheck = false;
  field.setAttribute('autocapitalize', 'off');
  field.setAttribute('aria-label', 'Subtitle text');
  field.style.cssText = 'position:fixed;left:0;top:0;width:1em;height:1.5em;padding:0;border:0;outline:0;resize:none;' +
    'overflow:hidden;white-space:pre;background:#fff;color:#000;text-decoration:underline;opacity:0;pointer-events:none;z-index:9000;';
  document.body.append(field);

  // Under the caret, which is where the input method shows its suggestions
  function place() {
    const [x, y, height] = Module.ccall('aegisub_caret', 'string').split(' ').map(Number);
    Object.assign(field.style, { left: x + 'px', top: y + 'px', height: height + 'px', font: height * 0.75 + 'px / ' + height + 'px sans-serif' });
  }

  function finish() {
    const text = field.value;
    field.value = '';
    if (text) Module.ccall('wx_insert_text', null, ['string'], [text]);
  }

  field.addEventListener('compositionstart', () => {
    place();
    field.style.opacity = 1;
  });
  field.addEventListener('compositionupdate', (e) => { field.style.width = e.data.length + 1 + 'em'; });
  field.addEventListener('compositionend', () => {
    field.style.opacity = 0;
    field.style.width = '1em';
    finish();
  });
  field.addEventListener('input', (e) => { if (!e.isComposing) finish(); });
  // Keys which are part of a composition are none of the editor's business
  for (const type of ['keydown', 'keypress', 'keyup'])
    field.addEventListener(type, (e) => { if (e.isComposing || e.keyCode === 229 || e.key === 'Dead') e.stopPropagation(); });

  let wanted = false;
  // The browser forgets the focus e.g. when a focused button disappears. The editor still has it.
  for (const type of ['mouseup', 'keydown'])
    document.addEventListener(type, () => { if (wanted && document.activeElement === document.body) Module.textInput.start(); }, true);

  Module.textInput = {
    start() {
      wanted = true;
      if (window.wxDomUserFocusPending()) return; // on the way to another field
      place();
      field.focus({ preventScroll: true });
    },
    stop() {
      wanted = false;
      field.blur();
    },
  };
})();
