import crypto from 'node:crypto'
import { test, expect, loginOnPortal, callApi, adminCredentials } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { dbFind } from '../support/db'
import { adminToken, makeStudent, makeApprovedCompany, createJob, approveJob, apply, studentDocId } from '../support/world'

// AC-6.4: the admin assigns a subscription plan to a student in the real admin portal. The student's
// subscription view and application limit reflect the plan, the admin view agrees, and the limit is really
// enforced by the backend. UI, API and database are compared; non-admin tokens are refused.

interface SubDoc {
  _id: string
  studentId: string
  serviceId: string
  status: string
  endDate: string | null
}

interface StudentDocLite {
  subscriptionTier: string
  currentSubscriptionId: string
}

test('TC-6.4-1: admin assigns a plan; the student view, the admin view, the database and the enforced limit agree', async ({ browser, request, ev }) => {
  const e = ev('AC-6.4', 'TC-6.4-1', ['screenshot', 'api', 'db'])
  test.setTimeout(240_000)
  const admin = await adminToken(request)
  const adminLogin = adminCredentials()
  const tag = crypto.randomBytes(3).toString('hex')
  const planName = `QAE2E assign plan ${tag}`
  const LIMIT = 3

  // Fixture: a plan (created by an admin through the real API) and a student on the free plan.
  const created = await callApi(request, e, 'setup: admin creates a plan with a 3-application limit', 'POST', '/admin/subscription-plans', {
    token: admin,
    body: { name: planName, description: 'QA plan used to test admin assignment', priceINR: 999, priceUSD: 12, maxApplications: LIMIT, tier: 'paid' },
  })
  expect(created.status).toBe(201)
  const planId = String((created.body as { id?: string; _id?: string }).id ?? (created.body as { _id?: string })._id)

  const student = await makeStudent(request, e)
  const studentId = studentDocId(student.identity.username)
  const before = await callApi(request, e, 'student API: subscription before the assignment', 'GET', '/student/subscription', { token: student.token })
  expect((before.body as { applicationLimit?: number | null }).applicationLimit).toBe(2)
  await e.db('student before the assignment (free tier)', dbFind<StudentDocLite>('students', { _id: { $oid: studentId } }).docs[0])

  // Negative cases first: nothing may change.
  const other = await makeApprovedCompany(request, e, admin)
  expect((await callApi(request, e, 'student token tries to assign a plan', 'PATCH', `/admin/students/${studentId}/subscription`, { token: student.token, body: { serviceId: planId } })).status).toBe(403)
  expect((await callApi(request, e, 'company token tries to assign a plan', 'PATCH', `/admin/students/${studentId}/subscription`, { token: other.token, body: { serviceId: planId } })).status).toBe(403)
  expect((await callApi(request, e, 'admin sends an invalid plan id', 'PATCH', `/admin/students/${studentId}/subscription`, { token: admin, body: { serviceId: 'nope' } })).status).toBe(400)
  expect((await callApi(request, e, 'admin sends a plan id that does not exist', 'PATCH', `/admin/students/${studentId}/subscription`, { token: admin, body: { serviceId: '0123456789abcdef01234567' } })).status).toBe(404)
  expect(dbFind<StudentDocLite>('students', { _id: { $oid: studentId } }).docs[0]?.subscriptionTier, 'the refused requests changed nothing').toBe('free')

  // The admin assigns the plan in the real portal.
  const adminContext = await browser.newContext()
  const adminPage = await adminContext.newPage()
  await loginOnPortal(adminPage, 'admin', adminLogin.username, adminLogin.password)
  await expect(adminPage).not.toHaveURL(/\/login/)
  await adminPage.goto(`${PORTALS.admin}/students/${studentId}`)
  await adminPage.getByRole('button', { name: 'Subscription', exact: true }).click()
  await e.shot(adminPage, 'admin portal: the student subscription tab before the change')
  await adminPage.getByRole('button', { name: 'Change Subscription' }).click()
  const planOption = adminPage.locator('option', { hasText: planName })
  await adminPage.locator('select').filter({ has: planOption }).selectOption(String(await planOption.getAttribute('value')))
  await e.shot(adminPage, 'admin portal: the plan is selected in the assign dialog')
  await adminPage.getByRole('button', { name: 'Assign Plan' }).click()
  await expect(adminPage.getByText(planName).first()).toBeVisible()
  await e.shot(adminPage, 'admin portal: the plan is shown as the current subscription')

  // Database: a new active, quota-based subscription is current and the tier is paid.
  const studentDoc = dbFind<StudentDocLite>('students', { _id: { $oid: studentId } }).docs[0] as StudentDocLite
  const subscription = dbFind<SubDoc>('activesubscriptions', { _id: { $oid: studentDoc.currentSubscriptionId } }).docs[0] as SubDoc
  await e.db('student and current subscription after the assignment', { student: studentDoc, subscription })
  expect(studentDoc.subscriptionTier).toBe('paid')
  expect(subscription).toMatchObject({ serviceId: planId, status: 'active', endDate: null })

  // The admin API view and the student API view agree with the database.
  const adminView = await callApi(request, e, 'admin API: student detail after the assignment', 'GET', `/admin/students/${studentId}`, { token: admin })
  expect(JSON.stringify(adminView.body)).toContain(planName)
  const studentView = await callApi(request, e, 'student API: subscription after the assignment', 'GET', '/student/subscription', { token: student.token })
  const sv = studentView.body as { applicationLimit?: number | null; applicationsUsed?: number }
  expect(JSON.stringify(studentView.body)).toContain(planName)
  expect([sv.applicationLimit, sv.applicationsUsed]).toEqual([LIMIT, 0])

  // The real student portal shows the plan and the usage against the new limit.
  const studentContext = await browser.newContext()
  const studentPage = await studentContext.newPage()
  await loginOnPortal(studentPage, 'student', student.identity.username, student.identity.password)
  await expect(studentPage).toHaveURL(/\/dashboard/)
  await studentPage.goto(`${PORTALS.student}/subscription`)
  await expect(studentPage.getByText(planName).first()).toBeVisible()
  await expect(studentPage.getByText(`0 / ${LIMIT}`).first()).toBeVisible()
  await e.shot(studentPage, 'student portal: the current plan and the 0 / 3 application usage')

  // The limit is really enforced: three applications are accepted, the fourth is refused by the backend.
  const company = await makeApprovedCompany(request, e, admin)
  const jobs = []
  for (let i = 1; i <= LIMIT + 1; i += 1) {
    const job = await createJob(request, e, company.token, `limit ${i} ${tag}`)
    await approveJob(request, e, admin, job.id)
    jobs.push(job)
  }
  for (const job of jobs.slice(0, LIMIT)) {
    expect(await apply(request, e, student.token, job.id, `student applies within the limit (${job.title})`)).toBe(201)
  }
  const over = await callApi(request, e, 'student API: the fourth application (over the limit)', 'POST', `/student/jobs/${jobs[LIMIT]!.id}/apply`, { token: student.token })
  expect(over.status).toBe(403)
  expect((over.body as { isQuotaExhausted?: boolean; applicationLimit?: number }).isQuotaExhausted).toBe(true)
  expect((over.body as { applicationLimit?: number }).applicationLimit).toBe(LIMIT)
  const applications = dbFind('applications', { studentId: { $oid: studentId } }).count
  await e.db('applications stored for the student (exactly the limit)', { count: applications })
  expect(applications).toBe(LIMIT)

  await studentPage.reload()
  await expect(studentPage.getByText(`${LIMIT} / ${LIMIT}`).first()).toBeVisible()
  await e.shot(studentPage, 'student portal: usage shows 3 / 3 after the limit is reached')

  await adminContext.close()
  await studentContext.close()
})
