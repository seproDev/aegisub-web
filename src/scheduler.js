// Runtime half of the wxWidgets event loop (wxwidgets/src/wasm/evtloop.cpp calls
// into globalThis.__wxScheduler). It does two jobs:
//
// 1. Named waits: C++ begins a wait, suspends on it through JSPI, and is resumed
//    when something resolves it (modal dialogs, popup menus, the clipboard).
// 2. Shadow stacks: JSPI gives every suspended call its own native stack, but the
//    C stack in linear memory is shared. Each promising call gets its own region,
//    and the stack pointer is switched whenever one suspends or resumes.
//
// Resumes are strictly one per browser task. A resume takes several microtasks to
// get back into wasm, and a second one in between would swap the stack pointer.
;(function () {
  if (globalThis.__wxSchedulerInstalled || typeof document === 'undefined') return;
  globalThis.__wxSchedulerInstalled = true;

  const PROMISING = ['wx_dom_event', 'wx_dom_mouse', 'wx_window_close', 'wx_window_move', 'wx_window_resize',
    'ProcessEvents', 'wxWasmMailboxTick', 'wxWasmTopLevelTick', 'wxWasmJobTick'];
  const STACK_SIZE = 1 << 20;

  const main = { sp: 0 };   // main() runs on the default stack
  const freeStacks = [];
  const waits = new Map();  // token -> { kind, resolve, done, result }
  const wakeQueue = [];
  let nextToken = 1;
  let wakeArmed = false;

  // Where plain (non-suspending) calls may put their frames: below main()'s.
  const baseStack = () => main.sp || stackSave();

  const S = {
    dead: false,
    mailbox: [],
    _actStack: [],

    // ---- timers ----
    enqueueAfter(fn, arg, ms) {
      setTimeout(() => {
        if (S.dead) return;
        S.mailbox.push({ fn, arg });
        armMailbox();
      }, ms);
    },
    pop: () => S.mailbox.shift() || null,

    // ---- waits ----
    beginWait(kind) {
      if (S.dead) return 0;
      const token = nextToken++;
      waits.set(token, { kind, resolve: null, done: false, result: 0 });
      return token;
    },
    resolveWait(token, result) {
      const w = waits.get(token);
      if (!w || w.done) return;
      w.done = true;
      w.result = result | 0;
      if (w.resolve) w.resolve(w.result);
    },
    resolveTopWait(kind, result) {
      let top = 0;
      for (const [token, w] of waits) if (w.kind === kind && !w.done) top = token;
      if (top) S.resolveWait(top, result);
    },
    waitEarlyResolved: (token) => (!waits.has(token) || waits.get(token).done ? 1 : 0),
    takeWaitResult(token) {
      const w = waits.get(token);
      waits.delete(token);
      return w ? w.result : 0;
    },
    waitPromise: (token) => suspendOn(new Promise((resolve) => {
      const w = waits.get(token);
      if (!w || w.done) return resolve(w ? w.result : 0);
      w.resolve = resolve;
    }).finally(() => waits.delete(token))),

    // ---- other suspensions ----
    promiseYield: (promise) => suspendOn(Promise.resolve(promise)),
    // requestAnimationFrame stops in background tabs, where we still have to run timers
    frameYield: () => suspendOn(new Promise((resolve) => {
      const timer = setTimeout(resolve, 200);
      requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
    })),

    shutdown() { S.dead = true; S.mailbox.length = 0; },
  };
  globalThis.__wxScheduler = S;

  function armWake() {
    if (wakeArmed || !wakeQueue.length) return;
    wakeArmed = true;
    channel.port2.postMessage(0);
  }
  const channel = new MessageChannel(); // setTimeout would add 4ms per resume
  channel.port1.onmessage = () => {
    wakeArmed = false;
    const wake = wakeQueue.shift();
    if (wake) wake();
    armWake();
  };

  function suspendOn(promise) {
    const act = S._actStack.pop() || main;
    act.sp = stackSave();
    stackRestore(baseStack());
    return new Promise((resolve, reject) => {
      const wake = (settle) => (value) => {
        wakeQueue.push(() => {
          if (act !== main) S._actStack.push(act);
          stackRestore(act.sp);
          settle(value);
        });
        armWake();
      };
      promise.then(wake(resolve), wake(reject));
    });
  }

  function armMailbox() {
    if (S.mailboxArmed) return;
    S.mailboxArmed = true;
    setTimeout(async () => {
      S.mailboxArmed = false;
      if (S.dead) return;
      try { await Module._wxWasmMailboxTick(); } catch (e) { contain(e); }
      // A message can be left over when a handler was suspended; try again next frame.
      if (S.mailbox.length && !S.mailboxArmed) setTimeout(armMailbox, 16);
    }, 0);
  }

  // A handler that threw never released its hold on event dispatch, and a dialog
  // waiting on it would never close.
  function contain(e) {
    console.error('[aegisub] event handler failed:', e);
    Module._wx_dispatch_abandon?.();
    S.resolveTopWait('nested', 0);
    S.resolveTopWait('modal', 5101); // wxID_CANCEL
  }

  // Called once the exports exist and before main() starts.
  S.install = function () {
    for (const name of PROMISING) {
      const fn = Module['_' + name];
      if (!fn) throw new Error('missing export ' + name);
      Module['_' + name] = (...args) => {
        const base = freeStacks.pop() || _malloc(STACK_SIZE);
        const act = { sp: 0 };
        const callerSp = stackSave();
        S._actStack.push(act);
        stackRestore((base + STACK_SIZE) & ~15);
        const leave = () => {
          const i = S._actStack.lastIndexOf(act);
          if (i >= 0) S._actStack.splice(i, 1);
        };
        let finished = false;
        const done = () => {
          finished = true;
          leave();
          freeStacks.push(base);
        };
        let p;
        try { p = fn(...args); } catch (e) { done(); stackRestore(callerSp); throw e; }
        // Back here after either finishing or suspending for the first time
        leave();
        stackRestore(callerSp);
        return Promise.resolve(p).catch((e) => {
          console.error('[aegisub] ' + name + ' failed: ' + (e && e.stack || e));
          throw e;
        }).finally(() => {
          if (!finished) done();
          if (!S._actStack.length) stackRestore(baseStack());
        });
      };
    }
  };
})();
