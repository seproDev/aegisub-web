// Reads the files behind blob_file.cpp, in a worker of its own.
//
// Firefox can't finish most ways of reading a file while the main thread waits for
// something, which may well be the thread that wants the data. A FileReaderSync can.
;(function () {
  if (typeof document === 'undefined') return;

  function reader() {
    const files = new Map();
    const waiting = []; // for a file which is still on its way
    let memory;

    function read(request) {
      const { id, start, end } = request;
      const [out, done] = [request.out >>> 0, request.done >>> 0]; // addresses above 2 GB arrive as negative numbers
      if (!files.has(id)) return waiting.push(request);
      let length = -1;
      try {
        const data = new Uint8Array(new FileReaderSync().readAsArrayBuffer(files.get(id).slice(start, end)));
        new Uint8Array(memory.buffer).set(data, out);
        length = data.length;
      } catch (e) {
        console.error('[aegisub] reading a local file failed:', e);
      }
      const flag = new Int32Array(memory.buffer, done, 1);
      Atomics.store(flag, 0, length);
      Atomics.notify(flag, 0);
    }

    self.onmessage = ({ data }) => {
      if (data.memory) {
        memory = data.memory;
        self.channel = new BroadcastChannel(data.channel); // for the threads
        channel.onmessage = (e) => read(e.data);
        postMessage('ready');
      } else if (data.file) {
        files.set(data.id, data.file);
        waiting.splice(0).forEach(read);
      } else {
        read(data);
      }
    };
  }

  const channel = 'aegisub-' + crypto.randomUUID();
  let worker;
  let ready;
  let count = 0;

  // Makes a File or Blob available as directory/name
  Module.mountBlob = async (directory, name, file) => {
    ready ??= new Promise((resolve, reject) => {
      worker = Module.blobReader = new Worker(URL.createObjectURL(new Blob(['(' + reader + ')()'], { type: 'text/javascript' })));
      worker.onmessage = resolve;
      worker.onerror = reject;
      worker.postMessage({ memory: wasmMemory, channel });
    });
    await ready;
    worker.postMessage({ id: ++count, file });
    const err = Module.ccall('aegisub_mount_blob', 'number', ['string', 'string', 'string', 'number', 'number'],
      [directory, name, channel, count, file.size]);
    if (err) throw new Error('could not open ' + name + ' (error ' + err + ')');
  };
})();
