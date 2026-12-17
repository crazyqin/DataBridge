import { serve } from '@hono/node-server'
import { Apis } from './apis.ts'
import { createApp } from './app.ts'
import { Auth } from './auth.ts'
import { loadConfig } from './config.ts'
import { Checkpointer } from './checkpoint.ts'
import { openDb } from './db.ts'
import { Logs } from './logs.ts'
import { Sources } from './sources.ts'
import { Exports } from './exports.ts'
import { Audit } from './audit.ts'
import { LogMaintenance, LogSettings } from './retention.ts'
import { Monitor } from './monitor.ts'
import { Backups } from './backups.ts'

process.umask(0o077) // the data directory holds keys and password hashes
const config = loadConfig()
const db = openDb(config.dbFile)
const checkpointer = new Checkpointer(db, config.dbFile)
// Before the first account is created: a database without accounts or calls is a new installation (see LogSettings).
const logSettings = new LogSettings(db)
logSettings.ensure(config)
const maintenance = new LogMaintenance(db, logSettings)
const auth = new Auth(db, config)
const sources = new Sources(db, config)
const apis = new Apis(db, sources, config)
const logs = new Logs(db)
const audit = new Audit(db)
const exports = new Exports(config)
await exports.initialize()

const passwordFile = await auth.bootstrap()
if (passwordFile) console.log(`Initial admin password for "${config.adminUsername}" written to ${passwordFile}`)
apis.startSchedules()
apis.directory.start()

// Records past their retention go hourly, in small batches (see LogMaintenance); compression a restart interrupted resumes.
const housekeeping = setInterval(() => {
  void maintenance.cleanup('SCHEDULED')
  auth.prune()
}, 60 * 60 * 1000)
housekeeping.unref()
void maintenance.cleanup('SCHEDULED')
maintenance.resume()

const backups = new Backups(db, config)
await backups.initialize()
const monitor = new Monitor(db, config.dbFile, { apis, sources, maintenance, exports, checkpointer, backups })
const app = createApp({ config, db, auth, sources, apis, logs, audit, exports, logSettings, maintenance, checkpointer, monitor, backups })
const server = serve({ fetch: app.fetch, port: config.port }, info => {
  console.log(`DataBridge listening on port ${info.port} (time zone ${config.timezone})`)
})

const SHUTDOWN_GRACE_MS = 8000 // below Docker's default 10 s stop timeout

async function shutdown() {
  apis.stopSchedules()
  // Let in-flight calls finish and write their logs; streams still open after the grace period are cut.
  const grace = setTimeout(() => { if ('closeAllConnections' in server) server.closeAllConnections() }, SHUTDOWN_GRACE_MS)
  await new Promise(resolve => server.close(resolve))
  clearTimeout(grace)
  // Each step runs even if an earlier one fails, so the database is always closed.
  for (const step of [() => monitor.close(), () => backups.close(), () => exports.close(), () => apis.close(), () => maintenance.close(), () => sources.closeAll(), () => checkpointer.stop(), () => db.close()]) {
    try {
      await step()
    } catch (error) {
      console.error('Shutdown step failed:', error)
    }
  }
  process.exit(0)
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
