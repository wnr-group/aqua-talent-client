import crypto from 'node:crypto'
import { test, expect, loginOnPortal } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { dbFind } from '../support/db'
import { adminToken, makeApprovedCompany } from '../support/world'

// DIAGNOSTIC (not an acceptance test, never counted toward an AC). TC-2.4-1 once failed because
// POST /company/jobs answered 401 for a token that had just been accepted. This repeats the same
// "company submits a job in the real portal" step N times in isolation and records, for every
// submission, the HTTP status AND response body of POST /company/jobs, plus the company user record
// state whenever the answer is not 201. It cannot prove a race with OTHER processes; it shows whether
// the 401 happens on its own, with nothing else touching the QA database.

const RUNS = Number(process.env.TC24_DIAG_RUNS ?? 20)
const futureDate = (): string => new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10)

test(`DIAG-TC24: ${RUNS} isolated company job submissions, status and body of each POST /company/jobs`, async ({ browser, request, ev }) => {
  const e = ev('DIAG-TC24', 'DIAG-TC24-1', ['db'])
  test.setTimeout(RUNS * 60_000)
  const admin = await adminToken(request)
  const results: Array<Record<string, unknown>> = []

  for (let i = 1; i <= RUNS; i += 1) {
    const company = await makeApprovedCompany(request, e, admin)
    const tag = crypto.randomBytes(3).toString('hex')
    const context = await browser.newContext()
    const page = await context.newPage()
    const calls: Array<{ status: number; body: string }> = []

    page.on('response', async (response) => {
      if (response.url().endsWith('/company/jobs') && response.request().method() === 'POST') {
        calls.push({ status: response.status(), body: (await response.text().catch(() => '(unreadable)')).slice(0, 300) })
      }
    })

    await loginOnPortal(page, 'company', company.identity.username, company.identity.password)
    await expect(page).not.toHaveURL(/\/login/)
    await page.goto(`${PORTALS.company}/jobs/new`)
    await page.getByPlaceholder('e.g., Software Engineering Intern').fill(`QAE2E diag ${tag}`)
    await page.getByPlaceholder(/Describe the role/).fill(`QA diagnostic description ${tag}. It is long enough to satisfy the fifty character minimum.`)
    await page.getByPlaceholder(/List the required skills/).fill('QA requirements')
    await page.getByPlaceholder('e.g., Remote, New York, etc.').fill('Goa QA')
    await page.locator('select').first().selectOption('Full-time')
    await page.getByPlaceholder('e.g., $50,000 - $70,000').fill('$900 - $1,200')
    await page.locator('input[type="date"]').fill(futureDate())
    await page.getByRole('button', { name: 'Submit for Review' }).click()
    await page.waitForTimeout(2500)

    const toastSeen = await page.getByText(/submitted for review/i).first().isVisible().catch(() => false)
    const row: Record<string, unknown> = { run: i, at: new Date().toISOString(), calls, toastSeen }

    if (calls.length !== 1 || calls[0]?.status !== 201) {
      row.userRecord = dbFind('users', { username: company.identity.username }).count
    }

    results.push(row)
    await context.close()
  }

  const failures = results.filter((r) => (r.calls as unknown[]).length !== 1 || (r.calls as Array<{ status: number }>)[0]?.status !== 201)
  await e.db('DIAG-TC24 results: status and body of every POST /company/jobs', { runs: RUNS, failures: failures.length, results })
  test.info().annotations.push({ type: 'RECORDED', description: `${failures.length} of ${RUNS} submissions were not a single 201` })
})
