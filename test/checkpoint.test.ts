import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Checkpointer, openDb, transaction, writePause } from '../server/db.ts'

const pragma = (db: DatabaseSync, name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]

async function until(condition: () => boolean, label: string) {
  for (const started = Date.now(); !condition();) {
    if (Date.now() - started > 10_000) throw new Error(`timed out waiting until ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

test('the write-ahead log is copied back on a thread of its own, and a large write keeps pace with it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-checkpoint-'))
  const file = join(dir, 'databridge.db')
  const db = openDb(file)
  const checkpointer = new Checkpointer(db, file)
  try {
    // Commits no longer checkpoint on the main thread; the worker copies the pages into the database file.
    assert.equal(pragma(db, 'wal_autocheckpoint'), 0)
    db.exec('CREATE TABLE filler (data TEXT NOT NULL)')
    const insert = db.prepare('INSERT INTO filler (data) VALUES (?)')
    transaction(db, () => {
      for (let i = 0; i < 2000; i++) insert.run('x'.repeat(2000))
    })
    await until(() => statSync(file).size > 4_000_000, 'the worker copied the rows into the database file')

    // 24 MB in transactions of 400 KB. Without pausing, the log would hold all of it; in step with the checkpoints it
    // starts over once it passes 16 MiB.
    let largest = 0
    for (let round = 0; round < 60; round++) {
      transaction(db, () => {
        for (let i = 0; i < 200; i++) insert.run('y'.repeat(2000))
      })
      largest = Math.max(largest, statSync(`${file}-wal`).size)
      await writePause(db)
    }
    assert.ok(largest < 20 * 1024 * 1024, `the log grew to ${largest} bytes`)
    await until(() => statSync(file).size > 28_000_000, 'the worker copied the large write')
  } finally {
    await checkpointer.stop()
    // Without the worker, commits checkpoint again.
    assert.equal(pragma(db, 'wal_autocheckpoint'), 1000)
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a large write does not wait without a checkpoint thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'databridge-checkpoint-'))
  const db = openDb(join(dir, 'databridge.db'))
  try {
    assert.equal(pragma(db, 'wal_autocheckpoint'), 1000)
    await writePause(db)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
