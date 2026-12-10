import { defineConfig, devices } from '@playwright/test'
import base from './playwright.config'

// MANUAL diagnostics only: the zz-diag-* specs (for example the 20-submission TC-2.4-1 check). They are
// deliberately excluded from the normal regression in playwright.config.ts, so `npx playwright test` never
// runs them. Run one on purpose, with nothing else using the QA database:
//   AT2_RUN_LABEL=<label> npx playwright test -c playwright.diagnostics.config.ts
// Same evidence folder layout and reporters as the regression, so the results are kept the same way.
export default defineConfig({
  ...base,
  projects: [
    {
      name: 'diagnostics',
      testMatch: /specs\/zz-diag-.*\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 } },
    },
  ],
})
