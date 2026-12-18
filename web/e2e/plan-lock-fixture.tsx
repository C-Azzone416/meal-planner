// Test entry only: real app routes with a synthetic signed-in session, served under /e2e-session/ so that a full
// document reload (vite.config.ts rewrites that prefix to plan-lock.html) lands on THIS fixture again, never on
// the normal index or real authentication. Recipe API calls are mocked by the spec.
import React from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'
import { AuthProvider } from '../src/auth/AuthProvider'
import { AppRoutes } from '../src/App'
import type { AuthService } from '../src/auth/service'
import '../src/styles/app.css'
const user = { id: 'synthetic-lock-account', email: 'synthetic@example.test', emailVerified: true }
const service: AuthService = {
  getSession: async () => user,
  getToken: async () => 'synthetic-token',
  getAccessToken: async () => 'synthetic-token',
  signInWithPassword: async () => user,
  sendPasswordResetCode: async () => {},
  setPassword: async () => user,
  signOut: async () => {},
}
const router = createBrowserRouter(
  [{ path: '*', element: <AuthProvider serviceFactory={async () => service}><AppRoutes /></AuthProvider> }],
  { basename: '/e2e-session' },
)
createRoot(document.getElementById('root')!).render(<React.StrictMode><RouterProvider router={router} /></React.StrictMode>)
