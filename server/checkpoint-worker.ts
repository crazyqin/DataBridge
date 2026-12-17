import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

// Copies the write-ahead log back into the database on a connection of its own (see Checkpointer).
// A passive checkpoint waits for no reader or writer: it copies what it can and leaves the rest for the next pass.

const { dbFile, intervalMs } = workerData as { dbFile: string; intervalMs: number }
const db = new DatabaseSync(dbFile)
/** How far the previous pass copied, in frames of the log. */
let copied = 0
let timer: NodeJS.Timeout

function pass() {
  const { log, checkpointed } = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { log: number; checkpointed: number }
  // A pass copies the frames that were in the log when it began, so the ones written meanwhile show up in the next
  // pass: pending counts what this pass found waiting. A log shorter than before has started over.
  const pending = Math.max(0, log - (log >= copied ? copied : 0))
  // A reader still on an older snapshot holds the rest back; copying again at once would not help.
  const held = checkpointed < log
  copied = Math.max(0, checkpointed)
  parentPort!.postMessage({ log: Math.max(0, log), pending, held })
  timer = setTimeout(pass, pending > 0 && !held ? 0 : intervalMs)
}

timer = setTimeout(pass, intervalMs)
parentPort!.once('message', () => {
  clearTimeout(timer)
  db.close()
  parentPort!.close()
})
