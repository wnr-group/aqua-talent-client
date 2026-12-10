import { test, expect, newStudent, loginOnPortal, callApi } from '../support/fixtures'
import { PORTALS, TOKEN_KEY } from '../support/env'
import { applicationCount, restrictPlan, zonedJobFixture } from '../support/db'

// AC-4.6 (normal zone restriction, in the real student portal): a job in a zone that the student's
// plan does not include shows the zone lock instead of the restricted description, and the backend
// refuses the application. A student whose plan includes every zone sees the full job (control).
//
// NOT covered here (recorded as a known gap): the zone-lookup FAILURE case. It needs a fault
// injected into the backend, so it is verified by the service tests only, not by a browser test.

async function register(request: Parameters<typeof callApi>[0], e: Parameters<typeof callApi>[1], student: ReturnType<typeof newStudent>, label: string) {
  const result = await callApi(request, e, label, 'POST', '/auth/register/student', {
    body: { fullName: student.fullName, username: student.username, email: student.email, password: student.password, confirmPassword: student.password, studentId: student.studentId, isDGShipping: 'no' },
  })
  expect(result.status).toBe(201)
}

test('TC-4.6-1: a zone-locked job shows the lock, hides the description, and the backend refuses the application', async ({ browser, request, ev }) => {
  const e = ev('AC-4.6', 'TC-4.6-1', ['screenshot', 'api', 'db'])
  const restricted = newStudent()
  const open = newStudent()

  await register(request, e, restricted, 'setup: register the student whose plan will exclude the zone')
  await register(request, e, open, 'setup: register the control student (free plan, all zones)')

  const fixture = zonedJobFixture('zone-ui')
  const plan = restrictPlan(restricted.username)
  await e.db('fixture: zoned approved job and the restricted student plan (direct DB writes)', { jobId: fixture.jobId, zoneName: fixture.zoneName, plan })

  // --- The restricted student, in the real portal ---
  const restrictedContext = await browser.newContext()
  const page = await restrictedContext.newPage()
  await loginOnPortal(page, 'student', restricted.username, restricted.password)
  await expect(page).toHaveURL(/\/dashboard/)

  await page.goto(`${PORTALS.student}/student/jobs/${fixture.jobId}`)
  await expect(page.getByText('Zone-locked job')).toBeVisible()
  await expect(page.locator('body')).not.toContainText(fixture.description)
  await e.shot(page, 'UI: restricted student sees the zone lock and no job description')

  const token = (await page.evaluate((k) => localStorage.getItem(k), TOKEN_KEY)) as string

  // Backend result for the same student: locked, restricted fields withheld, application refused.
  const job = await callApi(request, e, 'restricted student: GET the job', 'GET', `/student/jobs/${fixture.jobId}`, { token })
  const jobBody = job.body as { isZoneLocked?: boolean; description?: unknown; requirements?: unknown; zoneLockReason?: { zone?: { name?: string } } }
  expect(job.status).toBe(200)
  expect(jobBody.isZoneLocked).toBe(true)
  expect(jobBody.description).toBeNull()
  expect(jobBody.requirements).toBeNull()
  expect(jobBody.zoneLockReason?.zone?.name).toBe(fixture.zoneName)

  const apply = await callApi(request, e, 'restricted student: POST apply', 'POST', `/student/jobs/${fixture.jobId}/apply`, { token })
  expect(apply.status).toBe(403)
  expect((apply.body as { isZoneLocked?: boolean }).isZoneLocked).toBe(true)

  const applications = applicationCount(restricted.username)
  await e.db('applications created by the restricted student (must be zero)', applications)
  expect(applications.applications).toBe(0)

  // --- Control: a student whose plan includes every zone sees the full job and may apply ---
  const openContext = await browser.newContext()
  const openPage = await openContext.newPage()
  await loginOnPortal(openPage, 'student', open.username, open.password)
  await expect(openPage).toHaveURL(/\/dashboard/)
  await openPage.goto(`${PORTALS.student}/student/jobs/${fixture.jobId}`)
  await expect(openPage.getByText(fixture.description)).toBeVisible()
  await expect(openPage.getByText('Zone-locked job')).toHaveCount(0)
  await e.shot(openPage, 'UI control: a student with access to every zone sees the full job')

  const openToken = (await openPage.evaluate((k) => localStorage.getItem(k), TOKEN_KEY)) as string
  const openJob = await callApi(request, e, 'control student: GET the job', 'GET', `/student/jobs/${fixture.jobId}`, { token: openToken })
  expect((openJob.body as { isZoneLocked?: boolean }).isZoneLocked).toBe(false)
  expect((openJob.body as { description?: string }).description).toBe(fixture.description)

  await restrictedContext.close()
  await openContext.close()
})
