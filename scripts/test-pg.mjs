// Runs the PostgreSQL tests (tests/postgres.test.js) against a THROWAWAY local
// PostgreSQL in Docker, then removes it. Never touches Supabase or any other
// remote database.
//
//   npm run test:pg
//
// - Uses only the PostgreSQL image already on this machine (PG_TEST_IMAGE,
//   default postgres:16-alpine; never downloads one: --pull=never).
// - The container listens on 127.0.0.1 only, with a random password that is
//   never printed, and is removed afterwards (also when tests fail).
// - CLEANTRACK_TEST_PG_URL may point at an existing LOCAL server instead
//   (localhost / 127.0.0.1 / ::1 only; anything else is refused).
// - DATABASE_URL and Supabase settings are removed from the tests' environment.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'

const IMAGE = process.env.PG_TEST_IMAGE || 'postgres:16-alpine'
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]']
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...opts })
// Throws (never exits) so the container is always removed in `finally`.
const fail = (msg) => {
  throw new Error(msg)
}

export function assertLocalUrl(url) {
  let u
  try {
    u = new URL(url)
  } catch {
    throw new Error('CLEANTRACK_TEST_PG_URL is not a valid connection string.')
  }
  if (!LOCAL_HOSTS.includes(u.hostname) || /supabase/i.test(url)) throw new Error('PostgreSQL tests only run against a local database (localhost). Refused.')
  return url
}

let container = null
let url = process.env.CLEANTRACK_TEST_PG_URL
try {
  if (url) {
    assertLocalUrl(url)
  } else {
    if (sh('docker', ['image', 'inspect', IMAGE]).status !== 0) fail(`the image ${IMAGE} is not on this machine (it is never downloaded automatically).`)
    const version = sh('docker', ['image', 'inspect', IMAGE, '--format', '{{range .Config.Env}}{{println .}}{{end}}']).stdout.match(/^PG_VERSION=(.+)$/m)?.[1] ?? 'unknown'
    const password = randomBytes(18).toString('hex')
    const name = `cleantrack-pgtest-${randomBytes(4).toString('hex')}`
    const run = sh('docker', ['run', '-d', '--rm', '--pull=never', '--name', name, '-e', 'POSTGRES_USER=cleantrack_test', '-e', 'POSTGRES_DB=postgres', '-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432', IMAGE], {
      env: { ...process.env, POSTGRES_PASSWORD: password },
    })
    if (run.status !== 0) fail(`could not start the test container (${(run.stderr || '').trim().split('\n').pop()}).`)
    container = name
    const port = sh('docker', ['port', name, '5432/tcp']).stdout.trim().split('\n')[0]?.split(':').pop()
    if (!port) fail('could not find the test container port.')
    // Ready = accepting connections over TCP (the image restarts once during init).
    let ready = false
    for (let i = 0; i < 60 && !ready; i++) {
      ready = sh('docker', ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'cleantrack_test', '-d', 'postgres']).status === 0
      if (!ready) sh('sleep', ['0.5'])
    }
    if (!ready) fail('the test PostgreSQL did not start in time.')
    url = `postgres://cleantrack_test:${password}@127.0.0.1:${port}/postgres`
    console.log(`test:pg: throwaway PostgreSQL ${version} (${IMAGE}) on 127.0.0.1:${port}`)
  }
  const env = { ...process.env, CLEANTRACK_TEST_PG_URL: url, NODE_ENV: 'test' }
  for (const k of ['DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_DB_URL', 'SUPABASE_PROJECT_REF', 'POSTGRES_URL', 'PGHOST', 'PGDATABASE', 'PGUSER', 'PGPASSWORD']) delete env[k]
  const tests = sh(process.execPath, ['--test', '--test-concurrency=1', 'tests/postgres.test.js'], { env, stdio: 'inherit' })
  process.exitCode = tests.status ?? 1
} catch (err) {
  console.error(`test:pg: ${err.message}`)
  process.exitCode = 1
} finally {
  if (container) sh('docker', ['rm', '-f', container])
}
