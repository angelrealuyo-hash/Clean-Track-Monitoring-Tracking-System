import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In development, the CleanTrack API (server/app.js) runs inside the Vite dev
// server at /api, so `npm run dev` starts everything with one command.
function cleanTrackApi() {
  let api
  return {
    name: 'cleantrack-api',
    apply: 'serve',
    async configureServer(server) {
      // Server-only settings (SMTP, secrets, DATABASE_URL) from .env; never
      // exposed to the browser (only VITE_* variables are, and none are used for these).
      try {
        process.loadEnvFile('.env')
      } catch {
        // No .env file: demo settings.
      }
      // The API is imported through a computed URL on purpose: Vite then does
      // not treat the server files as part of this config, so editing server
      // code does NOT restart the API (a restart runs pending database
      // migrations on the real database). Restart `npm run dev` to load
      // server changes, like any Node server.
      const serverEntry = new URL('./server/app.js', import.meta.url).href
      const logSafeEntry = new URL('./server/logSafe.js', import.meta.url).href
      const [{ default: express }, { createApi }, { describeError }] = await Promise.all([import('express'), import(/* @vite-ignore */ serverEntry), import(/* @vite-ignore */ logSafeEntry)])
      // CLEANTRACK_TICK_MS: how often automatic notifications run (tests use a short value).
      // Opens the database (PostgreSQL when DATABASE_URL is set, else SQLite).
      try {
        api = await createApi({ tickMs: Number(process.env.CLEANTRACK_TICK_MS) || 15_000 })
      } catch (err) {
        // Vite prints startup errors in full: hand it a log-safe one (no cause attached).
        throw new Error(`CleanTrack API did not start: ${describeError(err, { stack: false })}`)
      }
      const app = express()
      app.use('/api', api.router)
      server.middlewares.use(app)
      server.httpServer?.once('close', () => api.close())
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), cleanTrackApi()],
  server: {
    // Do not reload the page when the database file changes.
    watch: { ignored: ['**/server/data/**'] },
  },
})
