import { parentPort } from 'node:worker_threads'

// A checkpoint thread that stops answering once a write asks it for a pass, as if stuck in a disk sync.
parentPort!.on('message', (message: string) => {
  if (message === 'wake') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  parentPort!.close()
})
