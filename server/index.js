// Production server: serves the built app (dist/) and the API on one port.
//   npm run build && npm start
import express from 'express'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApi, tickMsFromEnv } from './app.js'
import { pageSecurityHeaders } from './security.js'
import { describeError } from './logSafe.js'

// `npm start` runs in production mode unless NODE_ENV says otherwise:
// CLEANTRACK_SECRET is then required and demo sign-in is off (server/security.js).
process.env.NODE_ENV ??= 'production'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
const port = Number(process.env.PORT || 3000)

const app = express()
// Behind a reverse proxy (hosting platform), set CLEANTRACK_TRUST_PROXY (e.g. 1 =
// one proxy hop) so sign-in limits see each visitor's address, not the proxy's.
if (process.env.CLEANTRACK_TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(process.env.CLEANTRACK_TRUST_PROXY) ? Number(process.env.CLEANTRACK_TRUST_PROXY) : process.env.CLEANTRACK_TRUST_PROXY)
app.disable('x-powered-by')
app.use(pageSecurityHeaders)
// Opens the database (PostgreSQL when DATABASE_URL is set, else SQLite) and
// checks the security settings; a problem stops startup with a clear message
// (never with a secret value in it).
let api
try {
  // CLEANTRACK_TICK_MS=0 turns the background job off (see tickMsFromEnv in server/app.js).
  const tickMs = tickMsFromEnv()
  api = await createApi({ tickMs })
  if (!tickMs) console.warn('CleanTrack: background job OFF (CLEANTRACK_TICK_MS=0): no automatic reminders, alerts, simulated GPS points or emails.')
} catch (err) {
  console.error(`CleanTrack did not start: ${describeError(err, { stack: false })}`)
  process.exit(1)
}
app.use('/api', api.router)
if (existsSync(dist)) {
  app.use(express.static(dist))
  // Let React Router handle every other page.
  app.get(/^(?!\/api).*/, (req, res) => res.sendFile(join(dist, 'index.html')))
} else {
  console.warn('dist/ not found: run "npm run build" first to serve the app.')
}
const server = app.listen(port, () => console.log(`CleanTrack running on http://localhost:${port} (${api.db.dialect === 'postgres' ? 'PostgreSQL' : 'SQLite'} database)`))
// Stop cleanly (finish queued work, close database connections).
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    server.close()
    api.close().finally(() => process.exit(0))
  })
