import crypto from 'node:crypto'
import { test, expect, loginOnPortal, callApi, adminCredentials, newCompany } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { companyState, dbFind } from '../support/db'
import { adminToken, makeStudent, makeApprovedCompany, createJob } from '../support/world'

// AC-6.2: the admin approves and rejects companies and jobs in the real admin portal. A rejection stores its
// reason and the affected party sees it; each outcome is reflected on the company and student sides. UI, API
// and database are checked together; non-admin tokens are refused by the backend.

interface JobDoc {
  status: string
  rejectionReason?: string | null
}

test('TC-6.2-1: company reject (reason required), re-approve and set-pending, and what the company can do after each', async ({ browser, request, ev }) => {
  const e = ev('AC-6.2', 'TC-6.2-1', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const adminLogin = adminCredentials()
  const company = newCompany()
  const REASON = 'QA: documents could not be verified'

  expect((await callApi(request, e, 'setup: register a company (pending)', 'POST', '/auth/register/company', { body: { ...company, confirmPassword: company.password } })).status).toBe(201)
  const companyId = companyState(company.username).companyId as string

  const context = await browser.newContext()
  const page = await context.newPage()
  await loginOnPortal(page, 'admin', adminLogin.username, adminLogin.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.admin}/companies`)
  await page.getByPlaceholder('Search by name, email...').fill(company.companyName)
  const row = page.getByRole('row').filter({ hasText: company.companyName })
  await expect(row).toBeVisible()

  // Reject in the UI: the confirm button stays disabled until a reason is typed.
  await row.getByRole('button', { name: 'Reject' }).click()
  await expect(page.getByRole('button', { name: 'Reject Company' })).toBeDisabled()
  await e.shot(page, 'admin portal: reject dialog, confirm disabled without a reason')
  await page.getByPlaceholder('Enter rejection reason...').fill(REASON)
  await expect(page.getByRole('button', { name: 'Reject Company' })).toBeEnabled()
  await page.getByRole('button', { name: 'Reject Company' }).click()
  await expect(row.getByText(/rejected/i).first()).toBeVisible()
  await expect(row).toContainText(REASON)
  await e.shot(page, 'admin portal: company rejected, the reason is shown in the list')

  const rejected = dbFind<{ status: string; rejectionReason: string }>('companies', { _id: { $oid: companyId } }).docs[0]
  await e.db('stored company after rejection', rejected)
  expect(rejected).toMatchObject({ status: 'rejected', rejectionReason: REASON })

  // The company side: refused at login with the reason; no public profile.
  const refused = await callApi(request, e, 'API: rejected company logs in', 'POST', '/auth/login', { body: { username: company.username, password: company.password, userType: 'company' } })
  expect(refused.status).toBe(403)
  expect(JSON.stringify(refused.body)).toContain(REASON)
  expect((await callApi(request, e, 'anonymous API: public profile of the rejected company', 'GET', `/companies/${companyId}/public`)).status).toBe(404)

  // Re-approve in the UI: the company can now log in.
  await row.getByRole('button', { name: 'Re-approve' }).click()
  await expect(row.getByText(/approved/i).first()).toBeVisible()
  await e.shot(page, 'admin portal: company re-approved')
  await e.db('stored company after re-approval', companyState(company.username))
  expect(companyState(company.username).companyStatus).toBe('approved')
  expect((await callApi(request, e, 'API: login after re-approval', 'POST', '/auth/login', { body: { username: company.username, password: company.password, userType: 'company' } })).status).toBe(200)
  expect((await callApi(request, e, 'anonymous API: public profile after approval', 'GET', `/companies/${companyId}/public`)).status).toBe(200)

  // Set Pending in the UI: the company is refused again, with the pending message.
  await row.getByRole('button', { name: 'Set Pending' }).click()
  await expect(row.getByText(/pending/i).first()).toBeVisible()
  await e.shot(page, 'admin portal: company set back to pending')
  expect(companyState(company.username).companyStatus).toBe('pending')
  const again = await callApi(request, e, 'API: login while pending again', 'POST', '/auth/login', { body: { username: company.username, password: company.password, userType: 'company' } })
  expect(again.status).toBe(403)
  expect(JSON.stringify(again.body)).toMatch(/pending approval/i)

  // Backend authorization and validation.
  const student = await makeStudent(request, e)
  const other = await makeApprovedCompany(request, e, admin)
  expect((await callApi(request, e, 'student token tries to approve a company', 'PATCH', `/admin/companies/${companyId}`, { token: student.token, body: { status: 'approved' } })).status).toBe(403)
  expect((await callApi(request, e, 'company token tries to approve a company', 'PATCH', `/admin/companies/${companyId}`, { token: other.token, body: { status: 'approved' } })).status).toBe(403)
  expect((await callApi(request, e, 'admin sends an invalid status', 'PATCH', `/admin/companies/${companyId}`, { token: admin, body: { status: 'banana' } })).status).toBe(400)
  expect((await callApi(request, e, 'admin rejects without a reason', 'PATCH', `/admin/companies/${companyId}`, { token: admin, body: { status: 'rejected' } })).status).toBe(400)
  expect(companyState(company.username).companyStatus, 'the failed requests changed nothing').toBe('pending')
  await context.close()
})

test('TC-6.2-2: job approve and reject (reason stored), and what the company and students then see', async ({ browser, request, ev }) => {
  const e = ev('AC-6.2', 'TC-6.2-2', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const adminLogin = adminCredentials()
  const company = await makeApprovedCompany(request, e, admin)
  const student = await makeStudent(request, e)
  const tag = crypto.randomBytes(3).toString('hex')
  const REASON = 'QA: the description is too vague'

  const toApprove = await createJob(request, e, company.token, `approve ${tag}`)
  const toReject = await createJob(request, e, company.token, `reject ${tag}`)

  const context = await browser.newContext()
  const page = await context.newPage()
  await loginOnPortal(page, 'admin', adminLogin.username, adminLogin.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.admin}/jobs`)
  await page.getByPlaceholder('Search by title or description...').fill(tag)
  const card = (title: string, button: string) => page.getByRole('button', { name: title }).locator(`xpath=ancestor::div[.//button[normalize-space()="${button}"]][1]`)
  await expect(card(toApprove.title, 'Approve')).toBeVisible()
  await e.shot(page, 'admin portal: two pending jobs')

  await card(toApprove.title, 'Approve').getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(card(toApprove.title, 'Set Pending')).toBeVisible()

  await card(toReject.title, 'Reject').getByRole('button', { name: 'Reject', exact: true }).click()
  await page.getByPlaceholder('Enter rejection reason (optional)...').fill(REASON)
  await page.getByRole('button', { name: 'Reject Job' }).click()
  await expect(page.getByText(`Rejection reason: ${REASON}`).first()).toBeVisible()
  await e.shot(page, 'admin portal: one job approved, one rejected with its reason shown')

  const approvedDoc = dbFind<JobDoc>('jobpostings', { _id: { $oid: toApprove.id } }).docs[0]
  const rejectedDoc = dbFind<JobDoc>('jobpostings', { _id: { $oid: toReject.id } }).docs[0]
  await e.db('stored jobs after the admin decisions', { approved: approvedDoc, rejected: rejectedDoc })
  expect(approvedDoc?.status).toBe('approved')
  expect(rejectedDoc).toMatchObject({ status: 'rejected', rejectionReason: REASON })

  // Company side: the reason is visible to the company that owns the job.
  const own = await callApi(request, e, 'company API: its rejected job', 'GET', `/company/jobs/${toReject.id}`, { token: company.token })
  expect(JSON.stringify(own.body)).toContain(REASON)

  // Student side: only the approved job is visible (API and the real student portal).
  const list = await callApi(request, e, 'student API: jobs of this run', 'GET', `/student/jobs?search=${tag}`, { token: student.token })
  expect(JSON.stringify(list.body)).toContain(toApprove.title)
  expect(JSON.stringify(list.body)).not.toContain(toReject.title)

  const studentContext = await browser.newContext()
  const studentPage = await studentContext.newPage()
  await loginOnPortal(studentPage, 'student', student.identity.username, student.identity.password)
  await expect(studentPage).toHaveURL(/\/dashboard/)
  await studentPage.goto(`${PORTALS.student}/student/jobs`)
  await studentPage.getByPlaceholder('Search by title or keywords...').fill(tag)
  await studentPage.getByPlaceholder('Search by title or keywords...').press('Enter')
  await expect(studentPage.getByText(toApprove.title).first()).toBeVisible()
  await expect(studentPage.getByText(toReject.title)).toHaveCount(0)
  await e.shot(studentPage, 'student portal: the approved job is listed, the rejected job is not')

  // Backend authorization and validation.
  expect((await callApi(request, e, 'company token tries to approve a job', 'PATCH', `/admin/jobs/${toReject.id}`, { token: company.token, body: { status: 'approved' } })).status).toBe(403)
  expect((await callApi(request, e, 'student token tries to approve a job', 'PATCH', `/admin/jobs/${toReject.id}`, { token: student.token, body: { status: 'approved' } })).status).toBe(403)
  expect((await callApi(request, e, 'admin sends an invalid job status', 'PATCH', `/admin/jobs/${toReject.id}`, { token: admin, body: { status: 'banana' } })).status).toBe(400)
  expect(dbFind<JobDoc>('jobpostings', { _id: { $oid: toReject.id } }).docs[0]?.status, 'the refused requests changed nothing').toBe('rejected')

  await context.close()
  await studentContext.close()
})
