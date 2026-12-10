import type { APIRequestContext } from '@playwright/test'
import { test, expect, loginOnPortal, callApi } from '../support/fixtures'
import type { Evidence } from '../support/evidence'
import { PORTALS } from '../support/env'
import { dbFind } from '../support/db'
import { adminToken, makeStudent, makeApprovedCompany, createJob, approveJob, apply, applicationId, studentDocId, adminReview } from '../support/world'

// AC-4.1 .. AC-4.5 and AC-4.7: the student journey (browse, apply, limit, withdraw/reapply, hired block, status
// visibility). Every test compares UI, API and database and includes negative cases. Applications are created
// with REAL tokens through the real API; the UI checks drive the real student portal.

interface AppDoc {
  _id: string
  status: string
  studentId: string
  jobPostingId: string
  rejectionReason?: string | null
}

const appsFor = (studentUsername: string): AppDoc[] => dbFind<AppDoc>('applications', { studentId: { $oid: studentDocId(studentUsername) } }).docs

const asList = (body: unknown): Array<Record<string, unknown>> => {
  if (Array.isArray(body)) return body as Array<Record<string, unknown>>
  const first = Object.values((body ?? {}) as Record<string, unknown>).find((v) => Array.isArray(v))
  return (first ?? []) as Array<Record<string, unknown>>
}

async function companyAct(request: APIRequestContext, e: Evidence, company: string, appId: string, body: Record<string, unknown>, label: string) {
  return callApi(request, e, label, 'PATCH', `/company/applications/${appId}`, { token: company, body })
}

test('TC-4.1-1: students see only approved jobs; listing and detail match the stored job; other states are hidden', async ({ page, request, ev }) => {
  const e = ev('AC-4.1', 'TC-4.1-1', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const student = await makeStudent(request, e)
  const tag = `vis${Date.now().toString(36)}`

  const approved = await createJob(request, e, company.token, 'approved', { title: `QAE2E ${tag} APPROVED job` })
  await approveJob(request, e, admin, approved.id)
  const pending = await createJob(request, e, company.token, 'pending', { title: `QAE2E ${tag} PENDING job` })
  const draft = await createJob(request, e, company.token, 'draft', { title: `QAE2E ${tag} DRAFT job`, status: 'draft' })
  const unpublished = await createJob(request, e, company.token, 'unpublished', { title: `QAE2E ${tag} UNPUBLISHED job` })
  await approveJob(request, e, admin, unpublished.id)
  await callApi(request, e, 'setup: company unpublishes', 'PATCH', `/company/jobs/${unpublished.id}/unpublish`, { token: company.token })
  const closed = await createJob(request, e, company.token, 'closed', { title: `QAE2E ${tag} CLOSED job` })
  await approveJob(request, e, admin, closed.id)
  await callApi(request, e, 'setup: company closes', 'PATCH', `/company/jobs/${closed.id}/close`, { token: company.token })

  // Database: exactly the expected states.
  const stored = dbFind<{ _id: string; title: string; status: string }>('jobpostings', { title: { $regex: tag } }).docs
  await e.db('stored jobs and their statuses', stored.map((j) => ({ title: j.title, status: j.status })))
  expect(Object.fromEntries(stored.map((j) => [j.title.split(' ')[2], j.status]))).toEqual({
    APPROVED: 'approved', PENDING: 'pending', DRAFT: 'draft', UNPUBLISHED: 'unpublished', CLOSED: 'closed',
  })

  // API listing: only the approved job.
  const list = await callApi(request, e, 'student lists jobs matching the tag', 'GET', `/student/jobs?search=${tag}`, { token: student.token })
  expect(list.status).toBe(200)
  const text = JSON.stringify(list.body)
  expect(text).toContain(approved.title)
  for (const hidden of [pending, draft, unpublished, closed]) expect(text).not.toContain(hidden.title)

  // API detail: approved matches the stored record; every other state is not served.
  const detail = await callApi(request, e, 'student opens the approved job', 'GET', `/student/jobs/${approved.id}`, { token: student.token })
  expect(detail.status).toBe(200)
  expect(JSON.stringify(detail.body)).toContain(approved.title)
  for (const [name, job] of Object.entries({ pending, draft, unpublished, closed })) {
    const res = await callApi(request, e, `student opens the ${name} job directly`, 'GET', `/student/jobs/${job.id}`, { token: student.token })
    expect(res.status, `${name} job must not be served to a student`).toBe(404)
  }

  // UI: the real student portal shows the approved job and none of the others.
  await loginOnPortal(page, 'student', student.identity.username, student.identity.password)
  await expect(page).toHaveURL(/dashboard/)
  await page.goto(`${PORTALS.student}/student/jobs`)
  await page.getByPlaceholder('Search by title or keywords...').fill(tag)
  await page.getByPlaceholder('Search by title or keywords...').press('Enter')
  await expect(page.getByText(approved.title).first()).toBeVisible()
  for (const hidden of [pending, draft, unpublished, closed]) await expect(page.getByText(hidden.title)).toHaveCount(0)
  await e.shot(page, 'student portal: only the approved job is listed')

  await page.goto(`${PORTALS.student}/student/jobs/${approved.id}`)
  await expect(page.getByText(approved.title).first()).toBeVisible()
  await expect(page.getByText(String(approved.payload.location)).first()).toBeVisible()
  await e.shot(page, 'student portal: approved job detail matches the stored job')
})

test('TC-4.2-1: apply creates one pending application (UI, API, DB agree); a duplicate and invalid attempts are refused', async ({ page, request, ev }) => {
  const e = ev('AC-4.2', 'TC-4.2-1', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const student = await makeStudent(request, e, { profileLink: 'https://example.com/qa-apply-profile' })
  const job = await createJob(request, e, company.token, 'apply')
  await approveJob(request, e, admin, job.id)
  const notApproved = await createJob(request, e, company.token, 'apply-pending')

  // Positive: apply through the real UI.
  await loginOnPortal(page, 'student', student.identity.username, student.identity.password)
  await expect(page).toHaveURL(/dashboard/)
  await page.goto(`${PORTALS.student}/student/jobs/${job.id}`)
  await e.shot(page, 'student portal: job open, Apply Now available')
  await page.getByRole('button', { name: 'Apply Now' }).click()
  await expect.poll(() => appsFor(student.identity.username).length, { timeout: 15_000 }).toBe(1)

  const rows = appsFor(student.identity.username)
  await e.db('stored application after the UI apply', rows)
  expect(rows[0].status).toBe('pending')
  expect(String(rows[0].jobPostingId)).toBe(job.id)

  const mine = await callApi(request, e, 'student lists own applications', 'GET', '/student/applications', { token: student.token })
  expect(JSON.stringify(mine.body)).toContain(job.title)
  expect(JSON.stringify(mine.body)).toContain('pending')

  await page.goto(`${PORTALS.student}/my-applications`)
  await expect(page.getByText(job.title).first()).toBeVisible()
  await e.shot(page, 'student portal: application listed after applying')

  // The company does not see a pending application: the admin must review it first (same rule as AC-6.3).
  const before = await callApi(request, e, 'company lists the job applications (pending is not shown)', 'GET', `/company/jobs/${job.id}/applications`, { token: company.token })
  expect(JSON.stringify(before.body)).not.toContain(student.identity.fullName)
  await adminReview(request, e, admin, rows[0]._id, 'reviewed')
  const after = await callApi(request, e, 'company lists the job applications after admin review', 'GET', `/company/jobs/${job.id}/applications`, { token: company.token })
  expect(JSON.stringify(after.body)).toContain(student.identity.fullName)

  // Negative: duplicate, non-approved job, invalid id, no token, wrong role.
  const duplicate = await callApi(request, e, 'duplicate apply is refused', 'POST', `/student/jobs/${job.id}/apply`, { token: student.token })
  expect(duplicate.status).toBe(400)
  expect(JSON.stringify(duplicate.body)).toMatch(/already applied/i)
  expect(appsFor(student.identity.username)).toHaveLength(1)

  expect((await callApi(request, e, 'apply to a job that is not approved', 'POST', `/student/jobs/${notApproved.id}/apply`, { token: student.token })).status).toBe(404)
  expect((await callApi(request, e, 'apply with an invalid job id', 'POST', '/student/jobs/not-an-id/apply', { token: student.token })).status).toBe(400)
  expect((await callApi(request, e, 'apply without a token', 'POST', `/student/jobs/${job.id}/apply`)).status).toBe(401)
  expect((await callApi(request, e, 'a company token cannot apply', 'POST', `/student/jobs/${job.id}/apply`, { token: company.token })).status).toBe(403)
  await e.db('applications after every negative attempt (still exactly one)', appsFor(student.identity.username))
  expect(appsFor(student.identity.username)).toHaveLength(1)

  // UI: a second visit shows the job as already applied, with no Apply Now button.
  await page.goto(`${PORTALS.student}/student/jobs/${job.id}`)
  await expect(page.getByRole('button', { name: 'Apply Now' })).toHaveCount(0)
  await e.shot(page, 'student portal: job shows as already applied')
})

test('TC-4.3-1: the free application limit is enforced by the backend and shown in the UI; nothing extra is created', async ({ page, request, ev }) => {
  const e = ev('AC-4.3', 'TC-4.3-1', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const student = await makeStudent(request, e, { profileLink: 'https://example.com/qa-limit-profile' })
  const jobs = []

  for (const n of [1, 2, 3]) {
    const job = await createJob(request, e, company.token, `limit-${n}`)
    await approveJob(request, e, admin, job.id)
    jobs.push(job)
  }

  expect(await apply(request, e, student.token, jobs[0].id, 'application 1 of the free limit')).toBe(201)
  expect(await apply(request, e, student.token, jobs[1].id, 'application 2 of the free limit')).toBe(201)

  const over = await callApi(request, e, 'third application is refused by the backend', 'POST', `/student/jobs/${jobs[2].id}/apply`, { token: student.token })
  expect(over.status).toBe(403)
  const body = over.body as { isQuotaExhausted?: boolean; applicationsUsed?: number; applicationLimit?: number }
  expect(body.isQuotaExhausted).toBe(true)
  expect(body.applicationLimit).toBe(2)
  expect(body.applicationsUsed).toBe(2)

  const rows = appsFor(student.identity.username)
  await e.db('stored applications after the refused third attempt', rows)
  expect(rows).toHaveLength(2)
  expect(rows.some((r) => String(r.jobPostingId) === jobs[2].id)).toBe(false)

  await loginOnPortal(page, 'student', student.identity.username, student.identity.password)
  await expect(page).toHaveURL(/dashboard/)
  await page.goto(`${PORTALS.student}/student/jobs/${jobs[2].id}`)
  await expect(page.getByText('Application limit reached').first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Limit Reached' })).toBeDisabled()
  // The upgrade prompt: a link to the subscription page (the purchase itself is a payment flow, not tested here).
  const upgrade = page.getByRole('link', { name: /Upgrade Plan/ }).first()
  await expect(upgrade).toBeVisible()
  await expect(upgrade).toHaveAttribute('href', '/subscription')
  await e.shot(page, 'student portal: limit reached message, Upgrade Plan link and disabled button on the third job')
  expect(appsFor(student.identity.username)).toHaveLength(2)

  await upgrade.click()
  await expect(page).toHaveURL(/\/subscription$/)
  await expect(page.getByRole('heading', { name: 'Subscription', exact: true })).toBeVisible()
  await e.shot(page, 'student portal: the Upgrade Plan link opens the subscription page')
  expect(appsFor(student.identity.username)).toHaveLength(2)
})

test('TC-4.4-1: withdraw and reapply reuse the same application record (no duplicate); the quota behaviour is recorded', async ({ page, request, ev }) => {
  const e = ev('AC-4.4', 'TC-4.4-1', ['screenshot', 'api', 'db'])
  test.setTimeout(240_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const student = await makeStudent(request, e, { profileLink: 'https://example.com/qa-withdraw-profile' })
  const job = await createJob(request, e, company.token, 'withdraw')
  await approveJob(request, e, admin, job.id)
  const second = await createJob(request, e, company.token, 'withdraw-2')
  await approveJob(request, e, admin, second.id)
  const third = await createJob(request, e, company.token, 'withdraw-3')
  await approveJob(request, e, admin, third.id)

  expect(await apply(request, e, student.token, job.id)).toBe(201)
  const original = appsFor(student.identity.username)[0]

  // Withdraw through the real UI.
  await loginOnPortal(page, 'student', student.identity.username, student.identity.password)
  await expect(page).toHaveURL(/dashboard/)
  await page.goto(`${PORTALS.student}/my-applications`)
  await page.getByRole('button', { name: 'Withdraw' }).click()
  await expect.poll(() => appsFor(student.identity.username)[0]?.status, { timeout: 15_000 }).toBe('withdrawn')
  await e.shot(page, 'student portal: application withdrawn')
  await e.db('stored application after withdrawal', appsFor(student.identity.username))

  // Reapply through the real UI: the SAME record returns to pending.
  await page.goto(`${PORTALS.student}/student/jobs/${job.id}`)
  await page.getByRole('button', { name: 'Reapply Now' }).click()
  await expect.poll(() => appsFor(student.identity.username)[0]?.status, { timeout: 15_000 }).toBe('pending')
  const after = appsFor(student.identity.username)
  await e.db('stored application after reapply (same record, pending)', after)
  expect(after).toHaveLength(1)
  expect(after[0]._id).toBe(original._id)
  await e.shot(page, 'student portal: reapplied')

  // Record (do not judge) the quota behaviour: free-tier usage counts application records, withdrawn included.
  expect(await apply(request, e, student.token, second.id, 'second application')).toBe(201)
  await callApi(request, e, 'withdraw the second application', 'PATCH', `/student/applications/${appsFor(student.identity.username).find((r) => String(r.jobPostingId) === second.id)?._id}/withdraw`, { token: student.token })
  const probe = await callApi(request, e, 'QUOTA PROBE: apply to a third job right after withdrawing one (current behaviour only, rule UNKNOWN)', 'POST', `/student/jobs/${third.id}/apply`, { token: student.token })
  await e.db('quota probe result: applications stored', appsFor(student.identity.username))
  test.info().annotations.push({ type: 'QUOTA-PROBE', description: `status ${probe.status}; the intended rule for withdrawn applications is UNKNOWN` })

  // Negative: only a pending application can be withdrawn; another student's cannot.
  const other = await makeStudent(request, e)
  const reviewedApp = appsFor(student.identity.username).find((r) => String(r.jobPostingId) === job.id) as AppDoc
  await adminReview(request, e, admin, reviewedApp._id, 'reviewed')
  const late = await callApi(request, e, 'withdraw after admin review is refused', 'PATCH', `/student/applications/${reviewedApp._id}/withdraw`, { token: student.token })
  expect(late.status).toBe(400)
  const stranger = await callApi(request, e, "another student cannot withdraw someone else's application", 'PATCH', `/student/applications/${reviewedApp._id}/withdraw`, { token: other.token })
  expect(stranger.status).toBe(403)
  expect(appsFor(student.identity.username).find((r) => r._id === reviewedApp._id)?.status).toBe('reviewed')
})

test('TC-4.5-1: a hired student cannot apply (UI and direct API); no application is created', async ({ page, request, ev }) => {
  const e = ev('AC-4.5', 'TC-4.5-1', ['screenshot', 'api', 'db'])
  test.setTimeout(240_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const student = await makeStudent(request, e, { profileLink: 'https://example.com/qa-hired-profile' })
  const hiredJob = await createJob(request, e, company.token, 'hired-job')
  await approveJob(request, e, admin, hiredJob.id)
  const otherJob = await createJob(request, e, company.token, 'other-job')
  await approveJob(request, e, admin, otherJob.id)

  expect(await apply(request, e, student.token, hiredJob.id)).toBe(201)
  const appId = applicationId(student.identity.username, hiredJob.id)
  await adminReview(request, e, admin, appId, 'reviewed')
  expect((await companyAct(request, e, company.token, appId, { status: 'interview_scheduled' }, 'company schedules the interview')).status).toBe(200)
  expect((await companyAct(request, e, company.token, appId, { status: 'offer_extended', offerDetails: 'QA offer' }, 'company extends the offer')).status).toBe(200)
  expect((await companyAct(request, e, company.token, appId, { status: 'hired' }, 'company hires the student')).status).toBe(200)

  const studentDoc = dbFind<{ isHired: boolean }>('students', { _id: { $oid: studentDocId(student.identity.username) } }).docs[0]
  await e.db('student record after being hired', studentDoc)
  expect(studentDoc.isHired).toBe(true)

  const blocked = await callApi(request, e, 'a hired student tries to apply (direct API)', 'POST', `/student/jobs/${otherJob.id}/apply`, { token: student.token })
  expect(blocked.status).toBe(403)
  expect(JSON.stringify(blocked.body)).toMatch(/hired/i)
  expect(appsFor(student.identity.username)).toHaveLength(1)

  await loginOnPortal(page, 'student', student.identity.username, student.identity.password)
  await expect(page).toHaveURL(/dashboard/)
  await page.goto(`${PORTALS.student}/student/jobs/${otherJob.id}`)
  await expect(page.getByRole('button', { name: 'Already Hired' })).toBeDisabled()
  await e.shot(page, 'student portal: hired student sees a disabled "Already Hired" button')
  await e.db('applications after the blocked attempts (still one)', appsFor(student.identity.username))
})

test('TC-4.7-1: status changes by the admin and the company appear in the student portal after a refresh', async ({ page, request, ev }) => {
  const e = ev('AC-4.7', 'TC-4.7-1', ['screenshot', 'api', 'db'])
  test.setTimeout(240_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const student = await makeStudent(request, e, { profileLink: 'https://example.com/qa-status-profile' })
  const rejected = await makeStudent(request, e)
  const job = await createJob(request, e, company.token, 'status')
  await approveJob(request, e, admin, job.id)

  expect(await apply(request, e, student.token, job.id)).toBe(201)
  expect(await apply(request, e, rejected.token, job.id, 'second student applies')).toBe(201)
  const appId = applicationId(student.identity.username, job.id)
  const rejectedAppId = applicationId(rejected.identity.username, job.id)

  await loginOnPortal(page, 'student', student.identity.username, student.identity.password)
  await expect(page).toHaveURL(/dashboard/)

  // After each change: read what the API now says, check the DB agrees, then confirm the portal shows the same label.
  const checkStep = async (step: string, expectedStatus: string) => {
    const mine = await callApi(request, e, `API after ${step}`, 'GET', '/student/applications', { token: student.token })
    const row = asList(mine.body).find((a) => JSON.stringify(a).includes(job.title)) as Record<string, unknown>
    expect(row.status).toBe(expectedStatus)
    expect(appsFor(student.identity.username)[0].status).toBe(expectedStatus)
    const label = String(row.studentFacingStatus ?? '')
    await page.goto(`${PORTALS.student}/my-applications`)
    await page.reload()
    await expect(page.getByText(job.title).first()).toBeVisible()
    if (label) await expect(page.getByText(label, { exact: false }).first()).toBeVisible()
    await e.shot(page, `student portal after ${step}: ${label || expectedStatus}`)
  }

  await checkStep('applying (pending)', 'pending')
  await adminReview(request, e, admin, appId, 'reviewed')
  await checkStep('admin review', 'reviewed')
  await companyAct(request, e, company.token, appId, { status: 'interview_scheduled', interviewDate: new Date(Date.now() + 5 * 86400000).toISOString() }, 'company schedules the interview')
  await checkStep('interview scheduled', 'interview_scheduled')
  await companyAct(request, e, company.token, appId, { status: 'offer_extended', offerDetails: 'QA offer details' }, 'company extends the offer')
  await checkStep('offer extended', 'offer_extended')
  await companyAct(request, e, company.token, appId, { status: 'hired' }, 'company hires the student')
  await checkStep('hired', 'hired')

  // Rejection path (admin review first, then the company rejects with a message the student can see).
  await adminReview(request, e, admin, rejectedAppId, 'reviewed')
  const rejection = await companyAct(request, e, company.token, rejectedAppId, { status: 'rejected', rejectionReason: 'QA rejection message' }, 'company rejects the second student')
  expect(rejection.status).toBe(200)
  const rejectedMine = await callApi(request, e, 'API for the rejected student', 'GET', '/student/applications', { token: rejected.token })
  expect(JSON.stringify(rejectedMine.body)).toContain('rejected')
  const stored = dbFind<AppDoc>('applications', { _id: { $oid: rejectedAppId } }).docs[0]
  await e.db('stored rejected application', stored)
  expect(stored.status).toBe('rejected')
  expect(stored.rejectionReason).toBe('QA rejection message')

  const rejectedPage = await page.context().newPage()
  await loginOnPortal(rejectedPage, 'student', rejected.identity.username, rejected.identity.password)
  await expect(rejectedPage).toHaveURL(/dashboard/)
  await rejectedPage.goto(`${PORTALS.student}/my-applications`)
  await expect(rejectedPage.getByText(job.title).first()).toBeVisible()
  await e.shot(rejectedPage, 'student portal: rejected application and its status label')

  // Not tested here: notifications and emails (outside this batch, reported as NOT VERIFIED).
})
