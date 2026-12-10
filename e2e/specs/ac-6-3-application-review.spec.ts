import { test, expect, loginOnPortal, callApi, adminCredentials } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { dbFind } from '../support/db'
import { adminToken, makeStudent, makeApprovedCompany, createJob, approveJob, apply, applicationId } from '../support/world'

// AC-6.3: the admin reviews applications in the real admin portal (approve = "reviewed", or reject with a
// reason). A company can only act on an application AFTER the admin has reviewed it; a rejected application
// never reaches the company. UI, API and database are compared; non-admin tokens are refused.

interface AppDoc {
  status: string
  rejectionReason?: string | null
  reviewedAt?: string | null
}

const stored = (id: string): AppDoc => dbFind<AppDoc>('applications', { _id: { $oid: id } }).docs[0] as AppDoc

test('TC-6.3-1: admin approves and rejects applications; the company can act only after the review; the student sees the outcome', async ({ browser, request, ev }) => {
  const e = ev('AC-6.3', 'TC-6.3-1', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const adminLogin = adminCredentials()
  const company = await makeApprovedCompany(request, e, admin)
  const job = await createJob(request, e, company.token, 'review')
  await approveJob(request, e, admin, job.id)
  const toApprove = await makeStudent(request, e)
  const toReject = await makeStudent(request, e)
  const REASON = 'QA: experience does not match the role'

  expect(await apply(request, e, toApprove.token, job.id, 'student A applies')).toBe(201)
  expect(await apply(request, e, toReject.token, job.id, 'student B applies')).toBe(201)
  const appA = applicationId(toApprove.identity.username, job.id)
  const appB = applicationId(toReject.identity.username, job.id)
  await e.db('both applications start as pending', { A: stored(appA), B: stored(appB) })
  expect([stored(appA).status, stored(appB).status]).toEqual(['pending', 'pending'])

  // Before the review the company cannot see or act on the applications.
  const before = await callApi(request, e, 'company API: applications before any admin review', 'GET', '/company/applications', { token: company.token })
  expect(JSON.stringify(before.body)).not.toContain(toApprove.identity.fullName)
  const early = await callApi(request, e, 'company API: tries to hire a pending application', 'PATCH', `/company/applications/${appA}`, { token: company.token, body: { status: 'hired' } })
  expect(early.status).toBe(400)
  expect(JSON.stringify(early.body)).toMatch(/reviewed by admin/i)
  expect(stored(appA).status, 'the refused action changed nothing').toBe('pending')

  // The admin reviews both in the real portal.
  const context = await browser.newContext()
  const page = await context.newPage()
  await loginOnPortal(page, 'admin', adminLogin.username, adminLogin.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.admin}/applications`)
  await page.getByPlaceholder('Search student name, email, job...').fill(job.title)
  const card = (name: string) => page.getByText(name).first().locator('xpath=ancestor::div[.//button[normalize-space()="Approve"]][1]')
  await expect(card(toApprove.identity.fullName)).toBeVisible()
  await e.shot(page, 'admin portal: two pending applications')

  await card(toApprove.identity.fullName).getByRole('button', { name: 'Approve', exact: true }).click()
  await expect.poll(() => stored(appA).status).toBe('reviewed')

  await card(toReject.identity.fullName).getByRole('button', { name: 'Reject', exact: true }).click()
  await page.getByPlaceholder('Enter the reason for rejection (optional)...').fill(REASON)
  await e.shot(page, 'admin portal: rejection dialog with the reason typed')
  await page.getByRole('button', { name: /^Reject( Application)?$/ }).last().click()
  await expect.poll(() => stored(appB).status).toBe('rejected')
  await e.shot(page, 'admin portal: one application approved, one rejected')

  const a = stored(appA)
  const b = stored(appB)
  await e.db('stored applications after the admin review', { approved: a, rejected: b })
  expect(a.reviewedAt, 'an approved application records the review time').toBeTruthy()
  expect(b).toMatchObject({ status: 'rejected', rejectionReason: REASON })

  // Student side: each student sees their own outcome.
  const mine = await callApi(request, e, 'student A API: own applications', 'GET', '/student/applications', { token: toApprove.token })
  expect(JSON.stringify(mine.body)).toMatch(/reviewed/)
  const rejectedView = await callApi(request, e, 'student B API: own applications', 'GET', '/student/applications', { token: toReject.token })
  expect(JSON.stringify(rejectedView.body)).toMatch(/rejected/)

  // Company side: the approved application is now visible and actionable; the rejected one never appears.
  const after = await callApi(request, e, 'company API: applications after the admin review', 'GET', '/company/applications', { token: company.token })
  expect(JSON.stringify(after.body)).toContain(toApprove.identity.fullName)
  expect(JSON.stringify(after.body)).not.toContain(toReject.identity.fullName)

  const step = await callApi(request, e, 'company API: schedules an interview on the reviewed application', 'PATCH', `/company/applications/${appA}`, {
    token: company.token,
    body: { status: 'interview_scheduled', interviewDate: new Date(Date.now() + 7 * 86400000).toISOString() },
  })
  expect(step.status).toBe(200)
  expect(stored(appA).status).toBe('interview_scheduled')
  const onRejected = await callApi(request, e, 'company API: acts on the application the admin rejected', 'PATCH', `/company/applications/${appB}`, { token: company.token, body: { status: 'hired' } })
  expect(onRejected.status).toBeGreaterThanOrEqual(400)
  expect(stored(appB).status, 'a rejected application stays rejected').toBe('rejected')

  const companyContext = await browser.newContext()
  const companyPage = await companyContext.newPage()
  await loginOnPortal(companyPage, 'company', company.identity.username, company.identity.password)
  await expect(companyPage).not.toHaveURL(/\/login/)
  await companyPage.goto(`${PORTALS.company}/applications`)
  await expect(companyPage.getByText(toApprove.identity.fullName).first()).toBeVisible()
  await expect(companyPage.getByText(toReject.identity.fullName)).toHaveCount(0)
  await e.shot(companyPage, 'company portal: only the admin-approved applicant appears')

  // Authorization: only an admin may review.
  const third = await makeStudent(request, e)
  expect(await apply(request, e, third.token, job.id, 'student C applies')).toBe(201)
  const appC = applicationId(third.identity.username, job.id)
  expect((await callApi(request, e, 'company token tries to review an application', 'PATCH', `/admin/applications/${appC}`, { token: company.token, body: { status: 'reviewed' } })).status).toBe(403)
  expect((await callApi(request, e, 'student token tries to review an application', 'PATCH', `/admin/applications/${appC}`, { token: third.token, body: { status: 'reviewed' } })).status).toBe(403)
  expect((await callApi(request, e, 'admin sends an invalid review status', 'PATCH', `/admin/applications/${appC}`, { token: admin, body: { status: 'hired' } })).status).toBe(400)
  expect(stored(appC).status, 'the refused requests changed nothing').toBe('pending')
  await context.close()
  await companyContext.close()
})
