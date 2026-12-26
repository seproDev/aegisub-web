import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  timeout: 60000,
  workers: 4,
  fullyParallel: true,
  reporter: 'list',
  projects: [{ name: 'chromium' }, { name: 'firefox' }],
  webServer: { command: 'python3 scripts/serve.py 8421', url: 'http://localhost:8421/', reuseExistingServer: true },
});
