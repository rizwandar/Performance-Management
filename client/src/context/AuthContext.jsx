import { createContext, useContext, useState, useEffect, useRef } from 'react'
import axios from 'axios'

const AuthContext = createContext(null)

// SEC-09: the session credential itself is no longer readable by client JS at
// all - it lives only in an httpOnly cookie the browser sends automatically.
// axios needs to be told to actually include cookies on cross-site requests
// (client and API are on different subdomains), and the server's CORS layer
// already echoes back an exact origin + Access-Control-Allow-Credentials for
// exactly this reason.
axios.defaults.withCredentials = true

// CORRECTED 2026-08-05 (was: reading a second, non-httpOnly csrf_token
// cookie via document.cookie). That never actually worked: document.cookie
// only ever exposes cookies belonging to the CURRENT page's own origin, and
// the csrf_token cookie is set by the API on a different registrable domain.
// The client's document.cookie call was silently returning null on every
// request, forever - not something Chrome's later CHIPS enforcement broke,
// it never worked at all. The server still sets and reads that cookie itself
// (see server/lib/authCookies.js) since its own read of it was never the
// broken half; the fix is that the web client now gets its own readable copy
// of the same value directly in the login/register/etc. response body
// instead, and holds it here in memory rather than trying to re-derive it
// from a cookie it structurally cannot see. Deliberately not persisted to
// localStorage (same reasoning as SEC-09 not persisting the session token
// there) - lost on a hard reload, which is why csrfToken gets re-fetched
// from GET /auth/csrf-token below whenever a cached user exists at boot.
let inMemoryCsrfToken = null
function setCsrfToken(value) {
  inMemoryCsrfToken = value || null
}

// Registered once at module load, not inside a component effect - same
// reasoning as before: a hard reload could fire a page's data request before
// AuthProvider has mounted, and this needs to be listening regardless.
let authStateHandlers = []

// SEC-15: separate, narrower subscriber list for vault-specific failures.
// VaultSessionContext (a sibling context, not part of AuthProvider) registers
// here so the response interceptor below can re-lock the shared vault
// session without pulling vault concerns into AuthContext itself, and
// without performing a full app logout - a vault lockout/failure should
// never be confused with the session itself expiring.
let vaultLockHandlers = []
export function onVaultSessionInvalidated(handler) {
  vaultLockHandlers.push(handler)
  return () => {
    vaultLockHandlers = vaultLockHandlers.filter(h => h !== handler)
  }
}

// Double-submit CSRF defense: the client echoes the csrf value (held in
// memory, see above) back as a header on every mutating request. A forged
// cross-site request can make the browser attach the session cookie
// automatically, but has no way to obtain this value at all - it's never
// exposed to any page except via a same-origin-to-the-API response body this
// app's own login/etc. calls receive, which an attacker's page can't read
// (CORS blocks that regardless of cookies riding along). Only mutating
// requests carry it - GET/HEAD/OPTIONS don't change state.
//
// After a hard reload the token is re-fetched at boot (see below), and a page
// that sends a POST on mount (Funeral Wishes lists its photos by POST) used to
// race that fetch: the POST left without a token, got a 403, and the photos
// silently failed to load. A mutating request made while that boot fetch is
// still in flight now waits for it first. Only the boot fetch is awaited, so
// login and logout, which set or clear the token directly, are unaffected.
let pendingCsrfFetch = null
axios.interceptors.request.use(async config => {
  const method = (config.method || 'get').toUpperCase()
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    if (!inMemoryCsrfToken && pendingCsrfFetch) await pendingCsrfFetch
    if (inMemoryCsrfToken) config.headers['X-CSRF-Token'] = inMemoryCsrfToken
  }
  return config
})

axios.interceptors.response.use(
  res => res,
  err => {
    // Only a genuinely invalid/missing/expired session should force a logout.
    // Plenty of authenticated routes also return 401 for "you typed the
    // wrong password" (vault unlock, vault password change, account
    // deletion confirmation, etc.) — those must NOT log the user out,
    // the calling component shows its own inline error instead.
    if (err.response?.status === 401 && err.response?.data?.session_expired) {
      authStateHandlers.forEach(fn => fn('logout'))
    } else if (err.response?.data?.vault_locked || err.response?.data?.vault_destroyed || err.response?.data?.force_logout) {
      // SEC-15: a vault-specific failure (temporary lockout from too many
      // incorrect attempts, or the vault being destroyed / the account
      // force-logged-out after too many). These fields only ever appear on
      // responses from the shared vault-password check (vaultAuth.js's
      // checkVault / _sendVaultFailResponse, and export.js's equivalent) -
      // re-lock the shared vault session so every vault page falls back to
      // its VaultLockScreen, instead of a background call (loading items,
      // saving, deleting, uploading) silently leaving a dead page behind
      // with a cached password the server has already rejected. This is
      // deliberately just a vault re-lock, not a full app logout - the
      // force_logout/vault_destroyed cases already trigger their own real
      // logout() from whichever component made the direct unlock/export
      // request (VaultLockScreen, ExportPage); this only covers the
      // background calls those components don't make.
      vaultLockHandlers.forEach(fn => fn())
    }
    return Promise.reject(err)
  }
)

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => {
    const stored = localStorage.getItem('user')
    return stored ? JSON.parse(stored) : null
  })
  // Whether the cached `user` above has actually been confirmed against a
  // live server session yet this page load. A cached user object can be
  // stale - e.g. a tab was closed instead of clicking Logout, or a session
  // simply expired with no open tab around to notice - and until this
  // flips true, isLoggedIn() must not treat the cached value as
  // authoritative. Otherwise privileged nav items (Premium badge, admin
  // links, upgrade prompts) can render for a moment from stale cache before
  // the mount-time session check below corrects them. No cached user at
  // all means there's nothing privileged to gate, so start verified.
  const [sessionVerified, setSessionVerified] = useState(() => !localStorage.getItem('user'))
  const [isViewAs, setIsViewAs] = useState(() => localStorage.getItem('viewAsActive') === '1')
  const viewAsTimerRef = useRef(null)

  const clearViewAsTimer = () => {
    if (viewAsTimerRef.current) {
      clearTimeout(viewAsTimerRef.current)
      viewAsTimerRef.current = null
    }
  }

  // Kept in step with `user` so callers registered once at mount can read the
  // current value instead of the one captured in their closure. The logout
  // handler below is exactly that case, and its stale closure was half of the
  // loop described on `notifyServer`.
  // Written in an effect rather than during render: a ref assignment in the
  // render body is a real violation (react-hooks/refs catches it), and an
  // effect is correct here anyway, since the only reader is a handler that
  // runs long after commit.
  const userRef = useRef(user)
  useEffect(() => { userRef.current = user }, [user])

  // `notifyServer: false` skips telling the server, for the one case where it
  // is already known to be pointless: a logout triggered BY a session-expired
  // 401. Without this the app looped on production (found 2026-10-05 in the
  // owner's console, roughly 45 requests in a row).
  //
  // The loop: any 401 carrying session_expired makes the response interceptor
  // fire every authStateHandler, which calls logout(), which POSTs
  // /auth/logout, which sits behind the auth middleware, which answers 401
  // session_expired, which re-enters the interceptor. The `if (user)` guard
  // did not stop it because the handler is registered once with an empty
  // dependency array (exhaustive-deps suppressed) and so closed over a `user`
  // that was never null from its point of view. It terminated only by
  // accident, once setCsrfToken(null) had made the calls fail CSRF with 403
  // instead, and a 403 carries no session_expired to re-trigger on.
  //
  // Worth keeping both halves of the fix: the flag makes the loop impossible
  // by construction, and userRef makes the guard mean what it says again.
  // /auth/logout is exempt from the login rate limiter (PR #213) so this could
  // not lock anyone out, but it still spent about a quarter of the 200-per-15
  // minute general API budget every time a session expired with a tab open.
  const logout = ({ notifyServer = true } = {}) => {
    // Fire-and-forget: tell the server so the logout is audit-logged and the
    // session cookie is cleared server-side. Guarded on `user` since there's
    // no cookie visibility to check client-side anymore.
    if (notifyServer && userRef.current) {
      axios.post(`${import.meta.env.VITE_API_URL}/auth/logout`)
        .catch(() => {/* best-effort — never block the client logout */})
    }
    clearViewAsTimer()
    setCsrfToken(null)
    localStorage.removeItem('user')
    localStorage.removeItem('viewAsCustomerName')
    localStorage.removeItem('viewAsActive')
    setUser(null)
    setIsViewAs(false)
  }

  useEffect(() => {
    const handler = (action) => {
      // The server already rejected the session, so there is nothing to tell
      // it and asking would 401 straight back into this handler. See the
      // comment on logout's notifyServer.
      if (action === 'logout') logout({ notifyServer: false })
    }
    authStateHandlers.push(handler)
    return () => {
      authStateHandlers = authStateHandlers.filter(h => h !== handler)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A hard reload loses the in-memory csrfToken even though the httpOnly
  // session cookie itself survives - re-fetch it once at boot whenever a
  // cached user looks logged in, so the very next mutating request after a
  // refresh doesn't fail CSRF for no reason the user did anything wrong.
  // Best-effort: if the session actually did expire, this 401s harmlessly
  // and the existing response interceptor above handles that separately.
  useEffect(() => {
    if (!user) return
    // Capped at 10 seconds: mutating requests wait on this fetch (see the
    // request interceptor), so a stalled response must not hold them forever.
    const fetchCsrf = axios.get(`${import.meta.env.VITE_API_URL}/auth/csrf-token`, { timeout: 10000 })
      .then(r => setCsrfToken(r.data?.csrf_token))
      .catch(() => {/* left null - the interceptor's session_expired handling covers a truly dead session */})
      .finally(() => {
        setSessionVerified(true)
        if (pendingCsrfFetch === fetchCsrf) pendingCsrfFetch = null
      })
    pendingCsrfFetch = fetchCsrf
    // The cached user is a snapshot from login, so a flag that changes later
    // (verifying the email from the link, possibly on another device) stayed
    // stale and the "please verify" banner never went away. Refresh just that
    // flag from the live record once per load.
    axios.get(`${import.meta.env.VITE_API_URL}/users/me`)
      .then(r => {
        const verified = r.data?.email_verified
        if (verified === undefined) return
        setUser(prev => {
          if (!prev || prev.email_verified === verified) return prev
          const next = { ...prev, email_verified: verified }
          localStorage.setItem('user', JSON.stringify(next))
          return next
        })
      })
      .catch(() => {/* best-effort, same as above */})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // csrfToken is only touched when a caller actually passes one - login()
  // also gets called from places like ProfilePage just to refresh the cached
  // display object after an edit, not to re-authenticate, and that must not
  // wipe out an otherwise-still-valid in-memory csrf value.
  const login = (userData, csrfToken) => {
    if (csrfToken !== undefined) setCsrfToken(csrfToken)
    localStorage.setItem('user', JSON.stringify(userData))
    setUser(userData)
    // This call itself is a live, just-confirmed server response (login,
    // register, or a ProfilePage-style cache refresh) - not stale cache -
    // so there's nothing to wait on verifying.
    setSessionVerified(true)
  }

  // The view-as JWT is minted and set as the session cookie entirely
  // server-side now (SEC-09) - this just updates the cached display state and
  // arms a proactive exit a little before the server-side cookie's 45-minute
  // expiry, so it falls back to the real session gracefully instead of the
  // cookie just expiring out from under an open tab with no client-held token
  // to notice the countdown from.
  const startViewAs = (customerName, editAllowed, csrfToken) => {
    setCsrfToken(csrfToken)
    localStorage.setItem('viewAsCustomerName', customerName || 'this customer')
    localStorage.setItem('viewAsActive', '1')
    const viewAsUser = { id: null, name: customerName, is_admin: 0, editAllowed: !!editAllowed }
    localStorage.setItem('user', JSON.stringify(viewAsUser))
    setUser(viewAsUser)
    setSessionVerified(true)
    setIsViewAs(true)
    clearViewAsTimer()
    viewAsTimerRef.current = setTimeout(() => { exitViewAs() }, 44 * 60 * 1000)
  }

  const exitViewAs = async () => {
    clearViewAsTimer()
    localStorage.removeItem('viewAsCustomerName')
    localStorage.removeItem('viewAsActive')
    setIsViewAs(false)
    try {
      const res = await axios.post(`${import.meta.env.VITE_API_URL}/org-portal/view-as/end`)
      if (res.data?.user) {
        setCsrfToken(res.data?.csrf_token)
        localStorage.setItem('user', JSON.stringify(res.data.user))
        setUser(res.data.user)
        setSessionVerified(true)
        return
      }
    } catch {
      // The view-as cookie may have already expired server-side (e.g. this
      // tab was asleep past 45 minutes) - nothing left to gracefully restore
      // to, fall back to a full logout below rather than leaving stale state.
    }
    logout()
  }

  // Deliberately NOT gated on sessionVerified: ProtectedRoute uses this to
  // decide whether to redirect to /login, and a real logged-in user
  // refreshing a protected page must not be bounced away from it for the
  // brief moment before the mount-time check below resolves. sessionVerified
  // is exposed separately below, for NavBar to gate privileged display
  // elements (which don't need to be correct on the very first paint,
  // just not misleadingly wrong for a moment).
  const isLoggedIn = () => !!user

  return (
    <AuthContext.Provider value={{ user, login, logout, isLoggedIn, isViewAs, startViewAs, exitViewAs, sessionVerified }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
