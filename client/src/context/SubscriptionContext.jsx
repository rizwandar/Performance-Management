import { createContext, useContext, useState, useEffect, useCallback } from 'react'
import axios from 'axios'
import { useAuth } from './AuthContext'

const API = import.meta.env.VITE_API_URL || '/api'

const FREE_SECTION_ROUTES = new Set([
  '/sections/messages',
  '/sections/songs-that-define-me',
  '/sections/lifes-wishes',
  '/sections/how-to-be-remembered',
])

const SubscriptionContext = createContext({
  isPremium: true, isPremiumConfirmed: false, plan: null, loading: false, signupTrialExpired: false, signupTrialAvailable: false, refresh: () => {},
})

export function SubscriptionProvider({ children }) {
  const { user }               = useAuth()
  // null means not known yet (still loading, or the request failed). It used
  // to start as, and fall back to, 'premium', which showed every free user a
  // PREMIUM badge on each page load and permanently whenever the API blipped.
  const [plan, setPlan]       = useState(null)
  // BIL-08: whether the free no-card signup trial has already ended for this
  // account (and no real subscription has replaced it) - lets locked-section
  // UI say "your trial has ended" instead of the generic Premium-section copy.
  const [signupTrialExpired, setSignupTrialExpired] = useState(false)
  // Post-BIL-08: whether this account is still eligible to start the no-card
  // signup trial (i.e. it's never been started) - true even after the user
  // declined the login interstitial, since declining only skips the prompt,
  // not the offer itself. Lets the Upgrade page show a self-serve option.
  const [signupTrialAvailable, setSignupTrialAvailable] = useState(false)
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(async () => {
    if (!user) { setPlan('free'); setSignupTrialExpired(false); setSignupTrialAvailable(false); return }
    setLoading(true)
    try {
      const r = await axios.get(`${API}/billing/access`)
      setPlan(r.data.plan)
      setSignupTrialExpired(!!r.data.signup_trial_expired)
      setSignupTrialAvailable(!!r.data.signup_trial_available)
    } catch {
      setPlan(null) // unknown: caps fail open below, but no badge is claimed
    }
    setLoading(false)
  }, [user])

  useEffect(() => { refresh() }, [refresh])

  return (
    // isPremium stays fail-open (anything but a confirmed free plan) because it
    // only decides whether add controls stand down; the server enforces caps.
    // isPremiumConfirmed is for anything that tells the user what plan they have.
    <SubscriptionContext.Provider value={{ isPremium: plan !== 'free', isPremiumConfirmed: plan === 'premium', plan, loading, signupTrialExpired, signupTrialAvailable, refresh }}>
      {children}
    </SubscriptionContext.Provider>
  )
}

export function useSubscription() { return useContext(SubscriptionContext) }
export { FREE_SECTION_ROUTES }
