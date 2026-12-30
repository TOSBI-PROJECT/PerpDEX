import { defineConfig } from '@playwright/test';

// Trades on real testnet. Needs the backend (api, indexer, keeper) running on this machine.
export default defineConfig({
  testDir: 'e2e',
  timeout: 420_000,
  expect: { timeout: 90_000 },
  use: { baseURL: 'http://localhost:3001', channel: 'chrome', screenshot: 'only-on-failure' },
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:3001',
    env: { NEXT_PUBLIC_E2E: '1' },
    reuseExistingServer: false,
  },
});
