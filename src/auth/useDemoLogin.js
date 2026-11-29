import { useEffect, useState } from 'react'
import { api } from '../api/client.js'

// Whether the demo sign-in buttons may be shown. DEVELOPMENT BUILDS ONLY:
// `import.meta.env.DEV` is false in production builds, so this is always
// false there; the login pages also check it directly, so the demo buttons are
// left out of the production build. Even in
// development, the server must allow it (CLEANTRACK_DEMO_LOGIN=true).
export function useDemoLogin() {
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    if (!import.meta.env.DEV) return undefined
    let live = true
    api('/auth/demo')
      .then((r) => live && setEnabled(Boolean(r?.enabled)))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  return import.meta.env.DEV && enabled
}
