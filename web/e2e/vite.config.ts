// Test-only dev-server proxy. Not referenced by the production build.
import { defineConfig, mergeConfig, type Plugin } from 'vite'
import base from '../vite.config.ts'
// Test-only: document requests under /e2e-session/ are the synthetic plan-lock fixture, so a full reload there
// can never fall through to the normal index page or real authentication.
const planLockEntry: Plugin = {
  name: 'e2e-plan-lock-entry',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.method === 'GET' && req.url?.startsWith('/e2e-session/')) req.url = '/e2e/plan-lock.html'
      next()
    })
  },
}
export default defineConfig(context => mergeConfig(base(context), {
  plugins: [planLockEntry],
  server: { proxy: {
    '/api': 'http://127.0.0.1:4182',
    '/__fixture': 'http://127.0.0.1:4182',
  } },
}))
