import { test, expect, loginOnPortal, callApi } from '../support/fixtures'
import { PORTALS, TOKEN_KEY } from '../support/env'
import { zonedJobFixture } from '../support/db'
import { makeStudent } from '../support/world'

// Regression test for FE-003 (frontend audit): the student job search used to read the zone list from
// the ADMIN-only /admin/zones endpoint. A student token is refused there (403), the failure was swallowed,
// and the zone dropdown and pills never appeared against the real backend. The page now reads the
// student endpoint /student/subscription/zones and filters on each job's own zoneId.
// This is a bug regression record; it is not one of the acceptance criteria.

test('TC-BUG-FE003-1: a student sees the zone filter on the real backend and it filters jobs by zone', async ({ page, request, ev }) => {
  const e = ev('BUG-FE003-ZONE-FILTER', 'TC-BUG-FE003-1', ['screenshot', 'api', 'db'])
  const fixture = zonedJobFixture('fe003-zone-filter')
  await e.db('fixture: an approved job in its own zone (direct DB write)', { jobId: fixture.jobId, zoneId: fixture.zoneId, zoneName: fixture.zoneName, title: fixture.title })

  const student = await makeStudent(request, e)
  await loginOnPortal(page, 'student', student.identity.username, student.identity.password)
  await expect(page).toHaveURL(/dashboard/)

  const token = (await page.evaluate((k) => localStorage.getItem(k), TOKEN_KEY)) as string

  // The backend facts the page depends on: the admin zone list refuses a student, the student list works.
  const adminZones = await callApi(request, e, 'student token on the ADMIN zone list (refused)', 'GET', '/admin/zones', { token })
  expect(adminZones.status).toBe(403)
  const studentZones = await callApi(request, e, 'student token on the student zone list', 'GET', '/student/subscription/zones', { token })
  expect(studentZones.status).toBe(200)

  const adminZoneRequests: number[] = []
  page.on('response', (response) => {
    if (response.url().includes('/admin/zones')) adminZoneRequests.push(response.status())
  })

  await page.goto(`${PORTALS.student}/student/jobs`)
  await expect(page.getByRole('heading', { name: 'Browse Jobs' })).toBeVisible()

  // The zone pill for the fixture's zone is on the page (before the fix there were no pills at all).
  const pill = page.getByRole('button', { name: fixture.zoneName, exact: true })
  await expect(pill).toBeVisible()
  await expect(page.getByText(fixture.title)).toBeVisible()
  await e.shot(page, 'UI: zone pills are shown to a student and the job is listed')

  // Filtering to the job's zone keeps the job.
  await pill.click()
  await expect(page.getByText(fixture.title)).toBeVisible()
  await e.shot(page, 'UI: filtered to the job zone, the job is still listed')

  // Filtering to any other zone hides it (needs a second zone; recorded if the QA data has only one).
  const otherPill = page.locator('button.rounded-full').filter({ hasNotText: fixture.zoneName }).filter({ hasNotText: /^All$/ }).first()

  if (await otherPill.count()) {
    await otherPill.click()
    await expect(page.getByText(fixture.title)).toHaveCount(0)
    await e.shot(page, 'UI: filtered to a different zone, the job is hidden')
  } else {
    test.info().annotations.push({ type: 'RECORDED', description: 'only one zone exists in the QA data, so the negative filter was not exercised' })
  }

  expect(adminZoneRequests, 'the student page must not call the admin zone list').toHaveLength(0)
})
