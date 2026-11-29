// Loads the signed-in user's data from the CleanTrack server and keeps it up to
// date. All three apps share the same server records; each user only receives
// what their role may see (server/policy + src/store/view.js).
//
// dispatch(action): shows the change immediately, sends it to the server, then
// replaces the local copy with the server's answer. If the server refuses
// (validation, permissions, conflicts), the change is undone and the server's
// reason is shown. Returns a promise: { ok: true } or { ok: false, error }.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { DataContext } from './dataContext.js'
import { dataReducer } from './dataReducer.js'
import { userKeyOf } from './view.js'
import { truckById, withLegacy } from './fleet.js'
import { forViewingTruck } from './viewingTruck.js'
import { useAuth } from '../auth/authContext.js'
import { useToast } from '../components/toast/toastContext.js'
import { api } from '../api/client.js'

const ROLES = ['admin', 'resident', 'driver']

// Office only: the truck the truck-specific screens show (Live Tracking,
// Collection Monitoring, Routes & Schedules, Collector's Management). Kept in
// this browser only, as a convenience; it never changes any record.
const FOCUS_KEY = 'cleantrack.admin.viewingTruck'
const readFocus = () => {
  try {
    return localStorage.getItem(FOCUS_KEY)
  } catch {
    return null
  }
}

export default function DataProvider({ children }) {
  const { pathname } = useLocation()
  const role = ROLES.find((r) => pathname === `/${r}` || pathname.startsWith(`/${r}/`)) ?? null
  const { sessions, logout } = useAuth()
  const session = role ? sessions[role] : null
  const token = session?.token ?? null
  const key = token ? `${role}:${token}` : null
  const toast = useToast()

  const [store, setStore] = useState({ key: null, status: 'idle', data: null, version: 0, email: null, error: null })
  const keyRef = useRef(key)
  useEffect(() => {
    keyRef.current = key
  })

  const handleError = useCallback(
    (err) => {
      if (err.status === 401 && role) {
        toast('Your session ended. Please sign in again.', 'error')
        logout(role, 'expired')
      }
      return err
    },
    [role, logout, toast],
  )

  const load = useCallback(async () => {
    if (!key) return
    const forKey = key
    try {
      const snap = await api('/state', { token })
      if (keyRef.current !== forKey) return
      setStore({ key: forKey, status: 'ready', data: snap.data, version: snap.version, email: snap.email, error: null })
    } catch (err) {
      handleError(err)
      if (keyRef.current !== forKey) return
      setStore((s) => (s.key === forKey && s.data ? { ...s, error: err.message } : { key: forKey, status: 'error', data: null, version: 0, email: null, error: err.message }))
    }
  }, [key, token, handleError])

  // First load (and reload when the user/app changes).
  useEffect(() => {
    // Fetching from the server is the purpose of this effect; state is set
    // when the response arrives.
    // eslint-disable-next-line react/set-state-in-effect
    load()
  }, [load])

  // Live updates: the server says "data changed" -> reload this user's snapshot.
  const versionRef = useRef(0)
  useEffect(() => {
    versionRef.current = store.version
  })
  useEffect(() => {
    if (!key || typeof EventSource === 'undefined') return undefined
    const source = new EventSource(`/api/events?token=${encodeURIComponent(token)}`)
    source.onmessage = (e) => {
      if (Number(e.data) > versionRef.current) load()
    }
    return () => source.close()
  }, [key, token, load])

  const ready = store.key === key && store.status === 'ready'
  const [focusTruckId, setFocus] = useState(readFocus)
  const setViewingTruck = useCallback((id) => {
    setFocus(id)
    try {
      localStorage.setItem(FOCUS_KEY, id)
    } catch {
      // Private window or blocked storage: the choice lasts until reload.
    }
  }, [])
  const raw = ready ? store.data : null
  // The office sees the single-truck fields for the truck it chose to view.
  const data = useMemo(
    () => (raw && role === 'admin' && focusTruckId && truckById(raw, focusTruckId) ? withLegacy(raw, focusTruckId) : raw),
    [raw, role, focusTruckId],
  )
  const user = useMemo(() => (role && session ? { role, refId: role === 'admin' ? 'ADMIN' : session.id } : null), [role, session])

  const dispatch = useCallback(
    async (sent) => {
      if (!key || !store.data || store.key !== key) return { ok: false, error: 'Not signed in.' }
      const action = role === 'admin' ? forViewingTruck(sent, data) : sent
      const forKey = key
      // Read state is per person: tag it with this user (the server does the same).
      const local = action.type.startsWith('notification/mark') ? { ...action, payload: { ...action.payload, userKey: userKeyOf(user) } } : action
      const before = store.data
      try {
        setStore((s) => (s.key === forKey && s.data ? { ...s, data: dataReducer(s.data, local) } : s))
      } catch {
        // The local preview failed; the server answer below decides.
      }
      try {
        const snap = await api('/actions', { token, body: action })
        if (keyRef.current === forKey) setStore((s) => ({ ...s, data: snap.data, version: snap.version, email: snap.email, error: null }))
        return { ok: true, data: snap.data }
      } catch (err) {
        handleError(err)
        if (keyRef.current === forKey) setStore((s) => (s.key === forKey ? { ...s, data: before } : s))
        if (err.status !== 401) toast(err.message, 'error')
        load()
        return { ok: false, error: err.message }
      }
    },
    [key, token, store, user, handleError, toast, load, role, data],
  )

  const value = useMemo(
    () => ({
      data,
      status: !key ? 'signed-out' : store.key !== key ? 'loading' : store.status,
      error: store.key === key ? store.error : null,
      email: store.email,
      token,
      dispatch,
      reload: load,
      role,
      // Office: which truck the truck-specific screens show.
      viewingTruckId: data?.truck?.id ?? null,
      setViewingTruck,
    }),
    [data, key, store, token, dispatch, load, setViewingTruck, role],
  )
  return <DataContext.Provider value={value}>{children}</DataContext.Provider>
}
