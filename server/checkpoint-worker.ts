import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

// Copies the write-ahead log back into the database on a connection of its own (see Checkpointer).
// A passive checkpoint waits for no reader or writer: it copies what it can and leaves the rest for the next pass.
// Passes run when the main thread asks for one ('wake') and otherwise every idleMs; there is only ever one timer.

const { dbFile, idleMs } = workerData as { dbFile: string; idleMs: number }
const db = new DatabaseSync(dbFile)
const checkpoint = db.prepare('PRAGMA wal_checkpoint(PASSIVE)')
let timer: NodeJS.Timeout | undefined
let immediate: NodeJS.Immediate | undefined

/** Runs the next pass at once (wake) or after idleMs; a pass already due at once is not scheduled twice. */
function schedule(soon: boolean) {
  clearTimeout(timer)
  timer = undefined
  if (soon) immediate ??= setImmediate(pass)
  else if (!immediate) timer = setTimeout(pass, idleMs)
}

function pass() {
  immediate = undefined
  const started = performance.now()
  const { log, checkpointed } = checkpoint.get() as { log: number; checkpointed: number }
  // Both are -1 when the database is not in WAL mode: then there is nothing to copy.
  parentPort!.postMessage({ log: Math.max(0, log), checkpointed: Math.max(0, checkpointed), ms: performance.now() - started })
  schedule(false)
}

parentPort!.on('message', (message: string) => {
  if (message === 'wake') return schedule(true)
  clearTimeout(timer)
  if (immediate) clearImmediate(immediate)
  db.close()
  parentPort!.close()
})
schedule(false)
