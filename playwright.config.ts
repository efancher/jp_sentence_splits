import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testIgnore: ['**/performance/**', '**/restore/**'], // Controlled measurements use their own configs.
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'on-first-retry',
  },
  webServer: {
    command: 'npm run build && npm run preview -- --host 127.0.0.1 --port 4173',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testMatch: ['clause-pilot.spec.ts', 'book-extras.spec.ts', 'review-document.spec.ts', 'reader-walkthrough.spec.ts', 'reader-tools.spec.ts', 'episode-preparation.spec.ts', 'sentence-lesson.spec.ts', 'real-chapter.spec.ts', 'native-pitch-practice.spec.ts', 'phrase-shadow.spec.ts', 'shadow-modes.spec.ts', 'chunk-chain.spec.ts', 'nhk-easy-import.spec.ts', 'quick-mine-resume.spec.ts', 'quick-mine-start.spec.ts', 'quick-mine-assistant.spec.ts', 'shadow-controls.spec.ts', 'quick-mine-extras.spec.ts', 'progress-stuck.spec.ts', 'production-check.spec.ts'],
    },
    {
      name: 'webkit',
      use: { ...devices['iPhone 13'] },
    },
  ],
});
