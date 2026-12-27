import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests',
  testMatch: 'dashboard.spec.ts',
  use: { baseURL: 'http://127.0.0.1:5173', colorScheme: 'light' },
  webServer: {
    command: 'pnpm dev --strictPort',
    url: 'http://127.0.0.1:5173',
    reuseExistingServer: true,
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1340, height: 940 } } },
    { name: 'mobile', use: { viewport: { width: 390, height: 844 } } },
  ],
})
