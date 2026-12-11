import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e', testMatch: 'timetable-editing.spec.ts',
  timeout: 90000, workers: 1, reporter: 'list',
  outputDir: 'test-results/timetable-editing',
  use: { baseURL: 'http://127.0.0.1:3207', serviceWorkers: 'block', screenshot: 'only-on-failure' },
  webServer: { command: 'node ../../node_modules/next/dist/bin/next dev -p 3207', cwd: './apps/web', url: 'http://127.0.0.1:3207/admin/timetable', reuseExistingServer: true, timeout: 120000 },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['iPhone 13'], defaultBrowserType: 'chromium' } },
  ],
});
