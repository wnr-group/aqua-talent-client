import type { Page, Route } from '@playwright/test'
import { test, expect, loginOnPortal } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { adminToken, makeStudent, makeApprovedCompany, createJob, approveJob } from '../support/world'

// ===========================================================================================
//  SIMULATED RESPONSES. NOT ACCEPTANCE EVIDENCE. EXCLUDED FROM EVERY AC STATUS.
//
//  The backend answers the job-detail request with 503 ZONE_CHECK_UNAVAILABLE only when its zone lookup
//  fails (fail-closed, covered by service tests). That cannot be produced in the real stack without
//  injecting a fault, so the 503 is simulated here. Login, the job and the student are real.
//  Regression test for the student job page: a 503 keeps the student on the page with a retry; any other
//  failure keeps the old behaviour (message and redirect to the job list).
// ===========================================================================================

const corsHeaders = (): Record<string, string> => ({
  'access-control-allow-origin': PORTALS.student,
  'access-control-allow-credentials': 'true',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
})

// Answers the job-detail request with the given failure `times` times, then lets requests through to the real backend.
async function failJobDetail(page: Page, jobId: string, status: number, body: unknown, times: number): Promise<{ failed: number }> {
  const state = { failed: 0 }

  // Only the API call: the page route /student/jobs/<id> has the same path but a different prefix.
  await page.route(new RegExp(`/api/student/jobs/${jobId}$`), async (route: Route) => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: corsHeaders() })
      return
    }

    if (state.failed < times) {
      state.failed += 1
      await route.fulfill({ status, headers: { ...corsHeaders(), 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return
    }

    await route.continue()
  })

  return state
}

test('SIM-GETJOB-1: a 503 on the job page keeps the student on the page with a Try again that recovers', async ({ page, request, ev }) => {
  const e = ev('SIM-GETJOB-503', 'SIM-GETJOB-1', ['screenshot'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const job = await createJob(request, e, company.token, 'sim-503')
  await approveJob(request, e, admin, job.id)
  const student = await makeStudent(request, e)

  await loginOnPortal(page, 'student', student.identity.username, student.identity.password)
  await expect(page).toHaveURL(/dashboard/)
  const state = await failJobDetail(page, job.id, 503, { error: 'We could not verify access to this job right now. Please try again shortly.', code: 'ZONE_CHECK_UNAVAILABLE' }, 1)

  await page.goto(`${PORTALS.student}/student/jobs/${job.id}`)
  await expect(page.getByText('We could not verify access to this job right now')).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/student/jobs/${job.id}$`))
  await e.shot(page, 'SIMULATED 503: student stays on the job page with a retry')

  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByText(job.title).first()).toBeVisible()
  await expect(page.getByText('We could not verify access to this job right now')).toHaveCount(0)
  expect(state.failed).toBe(1)
  await e.shot(page, 'after Try again the real job loads')
})

test('SIM-GETJOB-2: any other failure keeps the old behaviour (message and redirect to the job list)', async ({ page, request, ev }) => {
  const e = ev('SIM-GETJOB-503', 'SIM-GETJOB-2', ['screenshot'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const job = await createJob(request, e, company.token, 'sim-500')
  await approveJob(request, e, admin, job.id)
  const student = await makeStudent(request, e)

  await loginOnPortal(page, 'student', student.identity.username, student.identity.password)
  await expect(page).toHaveURL(/dashboard/)
  await failJobDetail(page, job.id, 500, { error: 'Server error' }, 1)

  await page.goto(`${PORTALS.student}/student/jobs/${job.id}`)
  await expect(page).toHaveURL(/\/student\/jobs$/)
  await expect(page.getByText('We could not verify access to this job right now')).toHaveCount(0)
  await e.shot(page, 'SIMULATED 500: redirected to the job list as before')
})
