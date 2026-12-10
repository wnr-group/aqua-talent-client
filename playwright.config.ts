import path from 'node:path'
import { defineConfig, devices } from '@playwright/test'
import { EVIDENCE_ROOT } from './e2e/support/env'

// AT2-QA-001 browser suite. Desktop Chromium only (approved scope). One worker, because every test
// shares the single isolated QA database. Traces are kept for every test (and always for failures);
// screenshots are taken explicitly by the evidence helper at each step, from the real portals.
export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  outputDir: path.join(EVIDENCE_ROOT, 'playwright', 'test-results'),
  reporter: [
    ['list'],
    ['json', { outputFile: path.join(EVIDENCE_ROOT, 'playwright', 'reports', 'results.json') }],
    ['html', { outputFolder: path.join(EVIDENCE_ROOT, 'playwright', 'reports', 'html'), open: 'never' }],
    ['./e2e/support/evidence-reporter.ts'],
  ],
  use: {
    trace: 'on',
    viewport: { width: 1366, height: 900 },
    actionTimeout: 15_000,
  },
  // Two projects: real acceptance checks, and clearly separate SIMULATED-response checks of the
  // payment UI (never counted toward any acceptance criterion).
  projects: [
    {
      name: 'chromium-desktop',
      // zz-diag-* specs are manual diagnostics (see playwright.diagnostics.config.ts), never part of the regression.
      testMatch: /specs\/(?!zz-diag-).*\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 } },
    },
    {
      name: 'simulated-g5',
      testMatch: /simulated\/.*\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 } },
    },
  ],
})
