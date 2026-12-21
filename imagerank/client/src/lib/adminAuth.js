import { useCallback, useEffect, useState } from 'react'
import axios from 'axios'

// Shared admin session helpers. Signing in trades the username and password for
// a 30-day session token (POST /api/admin/login), kept in localStorage so an
// admin stays signed in across tabs and browser restarts until it expires, and
// so every admin route (dashboard, analytics, image detail) gates the same way
// and a shareable link only resolves for a signed-in admin.
export const AUTH_STORAGE_KEY = 'adminToken'

// Before the token, the dashboard kept a Basic-auth credential (the password,
// base64-encoded) in sessionStorage under this key. Clear any left behind.
const LEGACY_STORAGE_KEY = 'adminAuth'
sessionStorage.removeItem(LEGACY_STORAGE_KEY)

function getToken() {
  return localStorage.getItem(AUTH_STORAGE_KEY)
}

export function authHeader() {
  const token = getToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

// Validates any stored token against the server on mount, then exposes
// sign-in/sign-out. `checking` is only true while a stored token is being
// re-validated, so first-time visitors see the login form immediately.
export function useAdminAuth() {
  const [authed, setAuthed] = useState(false)
  const [checking, setChecking] = useState(() => Boolean(getToken()))

  useEffect(() => {
    if (!getToken()) {
      return undefined
    }
    let active = true
    axios
      .get('/api/admin/me', { headers: authHeader() })
      .then(() => {
        if (active) {
          setAuthed(true)
        }
      })
      .catch((requestError) => {
        // Only a rejected token is thrown away; a network blip or server
        // restart must not sign the admin out of a session that is still good.
        if (requestError.response?.status === 401) {
          localStorage.removeItem(AUTH_STORAGE_KEY)
        }
      })
      .finally(() => {
        if (active) {
          setChecking(false)
        }
      })
    return () => {
      active = false
    }
  }, [])

  // Stable identities: pages list these in effect dependencies, and a new
  // function each render would refetch on every render, endlessly.
  const signIn = useCallback((token) => {
    localStorage.setItem(AUTH_STORAGE_KEY, token)
    setAuthed(true)
  }, [])

  const signOut = useCallback(() => {
    localStorage.removeItem(AUTH_STORAGE_KEY)
    setAuthed(false)
  }, [])

  return { authed, checking, signIn, signOut }
}
