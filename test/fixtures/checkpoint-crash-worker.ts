import { parentPort } from 'node:worker_threads'

// A checkpoint thread that dies as soon as a write asks it for a pass.
parentPort!.on('message', (message: string) => {
  if (message === 'wake') process.exit(3)
  parentPort!.close()
})
