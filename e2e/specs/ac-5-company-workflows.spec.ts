import { test, expect, loginOnPortal, callApi } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { dbFind } from '../support/db'
import { adminToken, makeStudent, makeApprovedCompany, createJob, approveJob, apply, applicationId, adminReview, jobPayload } from '../support/world'

// AC-5.1 .. AC-5.5: the company journey (create jobs, edit rules, lifecycle, own-applications only, application
// status transitions). UI, API and database are compared; each criterion has negative cases.

interface JobDoc {
  _id: string
  title: string
  status: string
  location?: string
  companyId: string
}

interface AppDoc {
  _id: string
  status: string
  rejectionReason?: string | null
}

const jobByTitle = (title: string): JobDoc[] => dbFind<JobDoc>('jobpostings', { title }).docs
const jobById = (id: string): JobDoc => dbFind<JobDoc>('jobpostings', { _id: { $oid: id } }).docs[0] as JobDoc
const appById = (id: string): AppDoc => dbFind<AppDoc>('applications', { _id: { $oid: id } }).docs[0] as AppDoc
const futureDate = (): string => new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10)

test('TC-5.1-1: valid jobs are created as pending/draft and listed; invalid input is rejected and creates nothing', async ({ page, request, ev }) => {
  const e = ev('AC-5.1', 'TC-5.1-1', ['screenshot', 'api', 'db'])
  test.setTimeout(240_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const tag = Date.now().toString(36)
  const title = `QAE2E create ${tag}`
  const draftTitle = `QAE2E draft ${tag}`

  await loginOnPortal(page, 'company', company.identity.username, company.identity.password)
  await expect(page).not.toHaveURL(/\/login/)

  // Negative first, in the UI: an empty submission is blocked and nothing is stored.
  await page.goto(`${PORTALS.company}/jobs/new`)
  await page.getByRole('button', { name: 'Submit for Review' }).click()
  await e.shot(page, 'company portal: empty form submitted, validation blocks it')
  await expect(page).toHaveURL(/jobs\/new/)
  expect(dbFind('jobpostings', { companyId: { $oid: company.companyId } }).count).toBe(0)

  // Positive: a complete job submitted for review.
  await page.getByPlaceholder('e.g., Software Engineering Intern').fill(title)
  await page.getByPlaceholder(/Describe the role/).fill(`QA description ${tag}. It is long enough to satisfy the fifty character minimum rule.`)
  await page.getByPlaceholder(/List the required skills/).fill('QA requirements')
  await page.getByPlaceholder('e.g., Remote, New York, etc.').fill('Remote QA')
  await page.locator('select').first().selectOption('Full-time')
  await page.getByPlaceholder('e.g., $50,000 - $70,000').fill('$1,000 - $2,000')
  await page.locator('input[type="date"]').fill(futureDate())
  await page.getByRole('button', { name: 'Submit for Review' }).click()
  await expect(page.getByText(/submitted for review/i).first()).toBeVisible()
  await e.shot(page, 'company portal: job submitted for review')
  const created = jobByTitle(title)
  await e.db('stored job (default status after submit)', created)
  expect(created).toHaveLength(1)
  expect(created[0].status).toBe('pending')
  expect(String(created[0].companyId)).toBe(company.companyId)

  // Positive: a draft with only a title.
  const draft = await callApi(request, e, 'company saves a draft with only a title', 'POST', '/company/jobs', { token: company.token, body: { title: draftTitle, status: 'draft' } })
  expect(draft.status).toBe(201)
  expect(jobByTitle(draftTitle)[0].status).toBe('draft')

  // List visibility: both appear in the company's own list (API and UI).
  const list = await callApi(request, e, 'company lists own jobs', 'GET', '/company/jobs', { token: company.token })
  expect(JSON.stringify(list.body)).toContain(title)
  expect(JSON.stringify(list.body)).toContain(draftTitle)
  await page.goto(`${PORTALS.company}/jobs`)
  await expect(page.getByText(title).first()).toBeVisible()
  await expect(page.getByText(draftTitle).first()).toBeVisible()
  await e.shot(page, 'company portal: job list shows the pending job and the draft')

  // Negative (API): invalid payloads are refused and nothing is stored.
  const before = dbFind('jobpostings', { companyId: { $oid: company.companyId } }).count
  const bad = [
    ['missing every field', {}],
    ['empty title', jobPayload('bad', { title: '' })],
    ['description too short', jobPayload('bad', { title: `QAE2E short ${tag}`, description: 'too short' })],
    ['invalid country id', jobPayload('bad', { title: `QAE2E country ${tag}`, countryId: 'not-an-id' })],
  ] as const

  for (const [name, body] of bad) {
    const res = await callApi(request, e, `invalid create: ${name}`, 'POST', '/company/jobs', { token: company.token, body })
    expect(res.status, name).toBe(400)
  }

  expect(dbFind('jobpostings', { companyId: { $oid: company.companyId } }).count).toBe(before)

  // Negative: a student token cannot create jobs; no token is refused.
  const student = await makeStudent(request, e)
  expect((await callApi(request, e, 'a student cannot create a job', 'POST', '/company/jobs', { token: student.token, body: jobPayload('x') })).status).toBe(403)
  expect((await callApi(request, e, 'creating a job needs a token', 'POST', '/company/jobs', { body: jobPayload('x') })).status).toBe(401)
})

test('TC-5.2-1: a company can edit its own draft/pending jobs only; approved and other companies\' jobs are refused', async ({ page, request, ev }) => {
  const e = ev('AC-5.2', 'TC-5.2-1', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const rival = await makeApprovedCompany(request, e, admin)
  const pendingJob = await createJob(request, e, company.token, 'edit-pending')
  const draftJob = await createJob(request, e, company.token, 'edit-draft', { status: 'draft' })
  const approvedJob = await createJob(request, e, company.token, 'edit-approved')
  await approveJob(request, e, admin, approvedJob.id)

  // Positive: pending and draft are editable; DB shows the new values.
  const editedTitle = `${pendingJob.title} EDITED`
  const okPending = await callApi(request, e, 'edit own pending job', 'PATCH', `/company/jobs/${pendingJob.id}`, { token: company.token, body: { title: editedTitle, location: 'Edited QA location' } })
  expect(okPending.status).toBe(200)
  expect(jobById(pendingJob.id)).toMatchObject({ title: editedTitle, location: 'Edited QA location', status: 'pending' })

  const okDraft = await callApi(request, e, 'edit own draft job', 'PATCH', `/company/jobs/${draftJob.id}`, { token: company.token, body: { location: 'Draft QA location' } })
  expect(okDraft.status).toBe(200)
  expect(jobById(draftJob.id).location).toBe('Draft QA location')
  await e.db('stored jobs after the allowed edits', [jobById(pendingJob.id), jobById(draftJob.id)])

  // Negative: approved job, another company's job, bad id, student token.
  const approvedBefore = jobById(approvedJob.id)
  expect((await callApi(request, e, 'edit an approved job is refused', 'PATCH', `/company/jobs/${approvedJob.id}`, { token: company.token, body: { title: 'HACKED approved title' } })).status).toBe(403)
  expect((await callApi(request, e, "another company edits this company's job", 'PATCH', `/company/jobs/${pendingJob.id}`, { token: rival.token, body: { title: 'HACKED by rival' } })).status).toBe(403)
  expect((await callApi(request, e, 'edit with an invalid id', 'PATCH', '/company/jobs/not-an-id', { token: company.token, body: { title: 'x' } })).status).toBe(400)
  const student = await makeStudent(request, e)
  expect((await callApi(request, e, 'a student cannot edit a job', 'PATCH', `/company/jobs/${pendingJob.id}`, { token: student.token, body: { title: 'x' } })).status).toBe(403)
  expect(jobById(approvedJob.id).title).toBe(approvedBefore.title)
  expect(jobById(pendingJob.id).title).toBe(editedTitle)
  await e.db('stored jobs after the refused edits (unchanged)', [jobById(approvedJob.id), jobById(pendingJob.id)])

  // UI: the edited title is what the company portal shows.
  await loginOnPortal(page, 'company', company.identity.username, company.identity.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.company}/jobs`)
  await expect(page.getByText(editedTitle).first()).toBeVisible()
  await e.shot(page, 'company portal: edited title shown in the job list')
})

test('TC-5.3-1: unpublish, republish and close behave per the lifecycle; closing rejects pending/reviewed applications; invalid transitions are refused', async ({ page, request, ev }) => {
  const e = ev('AC-5.3', 'TC-5.3-1', ['screenshot', 'api', 'db'])
  test.setTimeout(300_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const job = await createJob(request, e, company.token, 'lifecycle')
  const student = await makeStudent(request, e)

  // Invalid transitions on a pending job.
  expect((await callApi(request, e, 'unpublish a pending job is refused', 'PATCH', `/company/jobs/${job.id}/unpublish`, { token: company.token })).status).toBe(400)
  expect((await callApi(request, e, 'republish a pending job is refused', 'PATCH', `/company/jobs/${job.id}/republish`, { token: company.token })).status).toBe(400)
  expect(jobById(job.id).status).toBe('pending')

  await approveJob(request, e, admin, job.id)
  expect(jobById(job.id).status).toBe('approved')
  expect((await callApi(request, e, 'republish an approved job is refused', 'PATCH', `/company/jobs/${job.id}/republish`, { token: company.token })).status).toBe(400)

  // Unpublish and republish through the real company UI; the student side follows.
  await loginOnPortal(page, 'company', company.identity.username, company.identity.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.company}/jobs`)
  await page.getByText(job.title).first().locator('xpath=ancestor::div[.//button[normalize-space()="Unpublish"]][1]').getByRole('button', { name: 'Unpublish' }).click()
  await expect.poll(() => jobById(job.id).status, { timeout: 15_000 }).toBe('unpublished')
  await e.shot(page, 'company portal: job unpublished')
  expect((await callApi(request, e, 'student cannot open the unpublished job', 'GET', `/student/jobs/${job.id}`, { token: student.token })).status).toBe(404)
  expect((await callApi(request, e, 'student cannot apply to the unpublished job', 'POST', `/student/jobs/${job.id}/apply`, { token: student.token })).status).toBe(404)

  await page.reload()
  await page.getByText(job.title).first().locator('xpath=ancestor::div[.//button[normalize-space()="Republish"]][1]').getByRole('button', { name: 'Republish' }).click()
  await expect.poll(() => jobById(job.id).status, { timeout: 15_000 }).toBe('approved')
  await e.shot(page, 'company portal: job republished')
  expect((await callApi(request, e, 'student can open the republished job', 'GET', `/student/jobs/${job.id}`, { token: student.token })).status).toBe(200)

  // Close: pending and reviewed applications are rejected, later stages are left alone (recorded).
  const pendingStudent = student
  const reviewedStudent = await makeStudent(request, e)
  const interviewStudent = await makeStudent(request, e)
  expect(await apply(request, e, pendingStudent.token, job.id, 'student A applies (stays pending)')).toBe(201)
  expect(await apply(request, e, reviewedStudent.token, job.id, 'student B applies (will be reviewed)')).toBe(201)
  expect(await apply(request, e, interviewStudent.token, job.id, 'student C applies (will reach interview)')).toBe(201)
  const appA = applicationId(pendingStudent.identity.username, job.id)
  const appB = applicationId(reviewedStudent.identity.username, job.id)
  const appC = applicationId(interviewStudent.identity.username, job.id)
  await adminReview(request, e, admin, appB, 'reviewed')
  await adminReview(request, e, admin, appC, 'reviewed')
  await callApi(request, e, 'company schedules the interview for student C', 'PATCH', `/company/applications/${appC}`, { token: company.token, body: { status: 'interview_scheduled' } })

  const rival = await makeApprovedCompany(request, e, admin)
  expect((await callApi(request, e, "another company cannot close this company's job", 'PATCH', `/company/jobs/${job.id}/close`, { token: rival.token })).status).toBe(403)

  const closed = await callApi(request, e, 'company closes the job', 'PATCH', `/company/jobs/${job.id}/close`, { token: company.token })
  expect(closed.status).toBe(200)
  expect(jobById(job.id).status).toBe('closed')
  const after = [appById(appA), appById(appB), appById(appC)]
  await e.db('applications A (pending), B (reviewed), C (interview) after the job was closed', after)
  expect(after[0].status).toBe('rejected')
  expect(after[0].rejectionReason).toBe('Job posting has been closed')
  expect(after[1].status).toBe('rejected')
  test.info().annotations.push({ type: 'RECORDED', description: `interview_scheduled application after close: ${after[2].status} (not auto-rejected by current code)` })

  // A student who never applied cannot open the closed job. A student who already applied still can (the
  // controller keeps job details visible to applicants); that is recorded, not judged.
  const outsider = await makeStudent(request, e)
  expect((await callApi(request, e, 'a student who never applied cannot open the closed job', 'GET', `/student/jobs/${job.id}`, { token: outsider.token })).status).toBe(404)
  expect((await callApi(request, e, 'a student who never applied cannot apply to the closed job', 'POST', `/student/jobs/${job.id}/apply`, { token: outsider.token })).status).toBe(404)
  const applicantView = await callApi(request, e, 'RECORDED: an applicant opens the closed job', 'GET', `/student/jobs/${job.id}`, { token: student.token })
  test.info().annotations.push({ type: 'RECORDED', description: `applicant opening a closed job: HTTP ${applicantView.status}` })
  expect((await callApi(request, e, 'closing again is refused', 'PATCH', `/company/jobs/${job.id}/close`, { token: company.token })).status).toBe(400)
  expect((await callApi(request, e, 'republish a closed job is refused', 'PATCH', `/company/jobs/${job.id}/republish`, { token: company.token })).status).toBe(400)
  const draft = await createJob(request, e, company.token, 'close-draft', { status: 'draft' })
  expect((await callApi(request, e, 'closing a draft is refused', 'PATCH', `/company/jobs/${draft.id}/close`, { token: company.token })).status).toBe(400)

  await page.goto(`${PORTALS.company}/jobs`)
  await expect(page.getByText(job.title).first()).toBeVisible()
  await e.shot(page, 'company portal: closed job in the list')
})

test('TC-5.4-1: a company sees and manages only the applications for its own jobs', async ({ page, request, ev }) => {
  const e = ev('AC-5.4', 'TC-5.4-1', ['screenshot', 'api', 'db'])
  test.setTimeout(240_000)
  const admin = await adminToken(request)
  const companyA = await makeApprovedCompany(request, e, admin)
  const companyB = await makeApprovedCompany(request, e, admin)
  const jobA = await createJob(request, e, companyA.token, 'own-a')
  const jobB = await createJob(request, e, companyB.token, 'own-b')
  await approveJob(request, e, admin, jobA.id)
  await approveJob(request, e, admin, jobB.id)
  const studentA = await makeStudent(request, e)
  const studentB = await makeStudent(request, e)
  expect(await apply(request, e, studentA.token, jobA.id)).toBe(201)
  expect(await apply(request, e, studentB.token, jobB.id)).toBe(201)
  const appA = applicationId(studentA.identity.username, jobA.id)
  const appB = applicationId(studentB.identity.username, jobB.id)
  await adminReview(request, e, admin, appA, 'reviewed')
  await adminReview(request, e, admin, appB, 'reviewed')

  // API: each company's list contains only its own applicant.
  const listA = await callApi(request, e, 'company A lists all its applications', 'GET', '/company/applications', { token: companyA.token })
  expect(JSON.stringify(listA.body)).toContain(studentA.identity.fullName)
  expect(JSON.stringify(listA.body)).not.toContain(studentB.identity.fullName)
  const listB = await callApi(request, e, 'company B lists all its applications', 'GET', '/company/applications', { token: companyB.token })
  expect(JSON.stringify(listB.body)).toContain(studentB.identity.fullName)
  expect(JSON.stringify(listB.body)).not.toContain(studentA.identity.fullName)

  // Negative: cross-company reads and writes are refused and change nothing.
  expect((await callApi(request, e, "company B reads company A's job applications", 'GET', `/company/jobs/${jobA.id}/applications`, { token: companyB.token })).status).toBe(403)
  const cross = await callApi(request, e, "company B tries to update company A's application", 'PATCH', `/company/applications/${appA}`, { token: companyB.token, body: { status: 'rejected', rejectionReason: 'cross-company attempt' } })
  expect(cross.status).toBe(403)
  expect(appById(appA).status).toBe('reviewed')
  await e.db("company A's application after company B's refused attempt (still reviewed)", appById(appA))
  expect((await callApi(request, e, 'a student cannot list company applications', 'GET', '/company/applications', { token: studentA.token })).status).toBe(403)

  // UI: each company portal shows only its own applicant.
  await loginOnPortal(page, 'company', companyA.identity.username, companyA.identity.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.company}/applications`)
  await expect(page.getByText(studentA.identity.fullName).first()).toBeVisible()
  await expect(page.getByText(studentB.identity.fullName)).toHaveCount(0)
  await e.shot(page, 'company A portal: only its own applicant is listed')

  const pageB = await page.context().newPage()
  await loginOnPortal(pageB, 'company', companyB.identity.username, companyB.identity.password)
  await expect(pageB).not.toHaveURL(/\/login/)
  await pageB.goto(`${PORTALS.company}/applications`)
  await expect(pageB.getByText(studentB.identity.fullName).first()).toBeVisible()
  await expect(pageB.getByText(studentA.identity.fullName)).toHaveCount(0)
  await e.shot(pageB, 'company B portal: only its own applicant is listed')
})

test('TC-5.5-1: application status transitions follow the allowed path; invalid and final-state changes are refused; hiring sets isHired', async ({ page, request, ev }) => {
  const e = ev('AC-5.5', 'TC-5.5-1', ['screenshot', 'api', 'db'])
  test.setTimeout(300_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const job = await createJob(request, e, company.token, 'transitions')
  await approveJob(request, e, admin, job.id)
  const student = await makeStudent(request, e)
  const withdrawn = await makeStudent(request, e)
  expect(await apply(request, e, student.token, job.id)).toBe(201)
  expect(await apply(request, e, withdrawn.token, job.id, 'student W applies')).toBe(201)
  const appId = applicationId(student.identity.username, job.id)
  const withdrawnAppId = applicationId(withdrawn.identity.username, job.id)
  const act = (id: string, body: Record<string, unknown>, label: string) => callApi(request, e, label, 'PATCH', `/company/applications/${id}`, { token: company.token, body })

  // Pending (not yet reviewed by admin): the company can neither hire nor reject.
  expect((await act(appId, { status: 'hired' }, 'hire an unreviewed application')).status).toBe(400)
  expect((await act(appId, { status: 'rejected' }, 'reject an unreviewed application')).status).toBe(400)
  expect(appById(appId).status).toBe('pending')

  await adminReview(request, e, admin, appId, 'reviewed')

  // Reviewed: cannot skip ahead; invalid status values are refused.
  expect((await act(appId, { status: 'hired' }, 'reviewed to hired (skipping steps)')).status).toBe(400)
  expect((await act(appId, { status: 'offer_extended' }, 'reviewed to offer_extended (skipping the interview)')).status).toBe(400)
  expect((await act(appId, { status: 'pending' }, 'set status to pending')).status).toBe(400)
  expect((await act(appId, { status: 'nonsense' }, 'set an unknown status')).status).toBe(400)
  expect(appById(appId).status).toBe('reviewed')

  // Allowed step one through the real company UI.
  await loginOnPortal(page, 'company', company.identity.username, company.identity.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.company}/applications`)
  const card = page.getByText(student.identity.fullName).first().locator('xpath=ancestor::div[.//select][1]')
  await card.locator('select').selectOption('interview_scheduled')
  await e.shot(page, 'company portal: Interview Scheduled chosen for a reviewed application')
  await card.getByRole('button', { name: 'Apply', exact: true }).click()
  // Scheduling an interview asks for the date and notes first.
  await page.locator('input[type="datetime-local"]').fill(new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 16))
  await page.getByPlaceholder(/Add meeting link/).fill('QA interview notes')
  await e.shot(page, 'company portal: interview schedule dialog filled')
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect.poll(() => appById(appId).status, { timeout: 15_000 }).toBe('interview_scheduled')
  await e.shot(page, 'company portal: application moved to interview scheduled')

  expect((await act(appId, { status: 'hired' }, 'interview_scheduled to hired (skipping the offer)')).status).toBe(400)
  expect((await act(appId, { status: 'offer_extended', offerDetails: 'QA offer' }, 'extend the offer')).status).toBe(200)
  expect(appById(appId).status).toBe('offer_extended')
  const studentBefore = dbFind<{ isHired: boolean }>('students', { fullName: student.identity.fullName }).docs[0]
  expect(studentBefore.isHired).toBeFalsy()
  expect((await act(appId, { status: 'hired' }, 'hire the student')).status).toBe(200)
  const studentAfter = dbFind<{ isHired: boolean }>('students', { fullName: student.identity.fullName }).docs[0]
  await e.db('student record before and after hiring', { before: studentBefore, after: studentAfter })
  expect(studentAfter.isHired).toBe(true)

  // Final state: hired and rejected are immutable.
  expect((await act(appId, { status: 'rejected' }, 'reject an already hired application')).status).toBe(400)
  expect((await act(appId, { status: 'interview_scheduled' }, 'move a hired application back')).status).toBe(400)
  expect(appById(appId).status).toBe('hired')

  // Withdrawn applications cannot be processed.
  await callApi(request, e, 'student W withdraws', 'PATCH', `/student/applications/${withdrawnAppId}/withdraw`, { token: withdrawn.token })
  expect(appById(withdrawnAppId).status).toBe('withdrawn')
  expect((await act(withdrawnAppId, { status: 'rejected' }, 'process a withdrawn application')).status).toBe(400)
  expect(appById(withdrawnAppId).status).toBe('withdrawn')
  await e.db('final stored applications (hired and withdrawn stayed as they were)', [appById(appId), appById(withdrawnAppId)])
})
