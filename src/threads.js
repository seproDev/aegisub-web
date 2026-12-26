// Browsers start threads (workers) only while the main thread is idle, so some have to
// be ready in advance. Each takes several MB, therefore only a few are kept, and
// whatever needs more at once asks for them first (PrepareThreads in wait.h).
;(function () {
  if (typeof document === 'undefined') return;

  const SPARE = 4;
  const loading = new Map(); // worker -> promise
  let surplus = 0; // seen by the last check

  // Workers in the pool may still be loading
  function prepare(count) {
    while (PThread.unusedWorkers.length < count) {
      const worker = PThread.allocateUnusedWorker();
      loading.set(worker, PThread.loadWasmModuleToWorker(worker).finally(() => loading.delete(worker)));
    }
    return Promise.all(PThread.unusedWorkers.map((worker) => loading.get(worker)));
  }

  Module.threads = {
    prepare,
    ready: (count) => PThread.unusedWorkers.filter((worker) => !loading.has(worker)).length >= count,

    start() {
      // The version which is running, whatever is on the server later
      fetch(_scriptName).then((r) => r.ok && r.blob()).then((script) => {
        if (script) _scriptName = URL.createObjectURL(script);
      });
      setInterval(() => {
        prepare(SPARE);
        // Not needed any more, e.g. after a video was closed
        const extra = PThread.unusedWorkers.length - SPARE;
        if (extra > 0 && extra === surplus) PThread.unusedWorkers.splice(0, extra).forEach(terminateWorker);
        surplus = extra;
      }, 5000);
      const take = PThread.getNewWorker;
      PThread.getNewWorker = () => {
        setTimeout(() => prepare(SPARE));
        return take.call(PThread);
      };
    },
  };
})();
