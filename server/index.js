// Production server: serves the built app (dist/) and the API on one port.
//   npm run build && npm start
import express from 'express'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApi } from './app.js'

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
const api = createApi({ tickMs: Number(process.env.CLEANTRACK_TICK_MS) || 15_000 })
app.use('/api', api.router)
if (existsSync(dist)) {
  app.use(express.static(dist))
  // Let React Router handle every other page.
  app.get(/^(?!\/api).*/, (req, res) => res.sendFile(join(dist, 'index.html')))
} else {
  console.warn('dist/ not found: run "npm run build" first to serve the app.')
}
app.listen(port, () => console.log(`CleanTrack running on http://localhost:${port}`))
