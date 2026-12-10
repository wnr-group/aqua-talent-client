import crypto from 'node:crypto'
import { test, expect, loginOnPortal, callApi, adminCredentials } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { dbFind } from '../support/db'
import { adminToken, makeStudent, makeApprovedCompany, createJob, approveJob } from '../support/world'

// AC-2.4: a company creates a job in the real company portal; it appears in the admin pending queue with
// identical values; after the admin approves it in the admin portal it is visible to students and to the
// public with the same values. A pending, rejected, closed or unpublished job is NOT visible to students
// or the public. UI, API and database are compared at every step.

interface JobDoc {
  _id: string
  title: string
  description: string
  requirements: string
  location: string
  jobType: string
  salaryRange: string
  status: string
  rejectionReason?: string | null
}

const futureDate = (): string => new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10)

test('TC-2.4-1: company creates a job, the admin sees it pending and approves it, then students and the public see the same values', async ({ browser, request, ev }) => {
  const e = ev('AC-2.4', 'TC-2.4-1', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const student = await makeStudent(request, e)
  const adminLogin = adminCredentials()
  const tag = crypto.randomBytes(3).toString('hex')
  const job = {
    title: `QAE2E lifecycle ${tag}`,
    description: `QA lifecycle description ${tag}. This text is long enough to satisfy the fifty character minimum.`,
    requirements: `QA lifecycle requirements ${tag}`,
    location: 'Goa QA',
    jobType: 'Full-time',
    salaryRange: '$900 - $1,200',
  }

  // 1. The company creates the job in the real portal.
  const companyContext = await browser.newContext()
  const companyPage = await companyContext.newPage()
  await loginOnPortal(companyPage, 'company', company.identity.username, company.identity.password)
  await expect(companyPage).not.toHaveURL(/\/login/)
  await companyPage.goto(`${PORTALS.company}/jobs/new`)
  await companyPage.getByPlaceholder('e.g., Software Engineering Intern').fill(job.title)
  await companyPage.getByPlaceholder(/Describe the role/).fill(job.description)
  await companyPage.getByPlaceholder(/List the required skills/).fill(job.requirements)
  await companyPage.getByPlaceholder('e.g., Remote, New York, etc.').fill(job.location)
  await companyPage.locator('select').first().selectOption(job.jobType)
  await companyPage.getByPlaceholder('e.g., $50,000 - $70,000').fill(job.salaryRange)
  await companyPage.locator('input[type="date"]').fill(futureDate())
  await e.shot(companyPage, 'company portal: job form filled')
  await companyPage.getByRole('button', { name: 'Submit for Review' }).click()
  await expect(companyPage.getByText(/submitted for review/i).first()).toBeVisible()
  await e.shot(companyPage, 'company portal: job submitted for review')

  const stored = dbFind<JobDoc>('jobpostings', { title: job.title }).docs
  await e.db('stored job right after submission (must be pending, values identical)', stored)
  expect(stored).toHaveLength(1)
  const doc = stored[0] as JobDoc
  expect(doc).toMatchObject({ ...job, status: 'pending' })

  // 2. Not visible to students or the public while pending (API and student portal UI).
  const before = await callApi(request, e, 'student API: search for the job while pending', 'GET', `/student/jobs?search=${tag}`, { token: student.token })
  expect(JSON.stringify(before.body)).not.toContain(job.title)

  const studentContext = await browser.newContext()
  const studentPage = await studentContext.newPage()
  await loginOnPortal(studentPage, 'student', student.identity.username, student.identity.password)
  await expect(studentPage).toHaveURL(/\/dashboard/)
  await studentPage.goto(`${PORTALS.student}/student/jobs`)
  await studentPage.getByPlaceholder('Search by title or keywords...').fill(tag)
  await studentPage.getByPlaceholder('Search by title or keywords...').press('Enter')
  await expect(studentPage.getByText(job.title)).toHaveCount(0)
  await e.shot(studentPage, 'student portal: the pending job is not listed')

  // 3. The admin sees it pending with identical values, then approves it in the admin portal.
  const adminContext = await browser.newContext()
  const adminPage = await adminContext.newPage()
  await loginOnPortal(adminPage, 'admin', adminLogin.username, adminLogin.password)
  await expect(adminPage).not.toHaveURL(/\/login/)
  await adminPage.goto(`${PORTALS.admin}/jobs`)
  await adminPage.getByPlaceholder('Search by title or description...').fill(tag)
  // The admin job list is a list of cards: anchor on the card that holds this job's title and its Approve button.
  const row = adminPage.getByRole('button', { name: job.title }).locator('xpath=ancestor::div[.//button[normalize-space()="Approve"]][1]')
  await expect(row).toBeVisible()
  await expect(row.getByText(/pending/i).first()).toBeVisible()
  await expect(row).toContainText(company.identity.companyName)
  await e.shot(adminPage, 'admin portal: the job is in the pending queue with its company')

  const adminView = await callApi(request, e, 'admin API: the job detail', 'GET', `/admin/jobs/${doc._id}`, { token: admin })
  expect(adminView.body).toMatchObject({ title: job.title, description: job.description, requirements: job.requirements, location: job.location, jobType: job.jobType, salaryRange: job.salaryRange, status: 'pending' })

  await row.getByRole('button', { name: 'Approve' }).click()
  // The same card now shows the approved state: it offers "Set Pending" instead of "Approve".
  const approvedCard = adminPage.getByRole('button', { name: job.title }).locator('xpath=ancestor::div[.//button[normalize-space()="Set Pending"]][1]')
  await expect(approvedCard).toBeVisible()
  await expect(approvedCard.getByText(/approved/i).first()).toBeVisible()
  await expect(approvedCard.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0)
  await e.shot(adminPage, 'admin portal: the job card now shows the approved state')
  const approved = dbFind<JobDoc>('jobpostings', { _id: { $oid: doc._id } }).docs[0] as JobDoc
  await e.db('stored job after approval', approved)
  expect(approved.status).toBe('approved')

  // 4. Visible to students (list and detail) and the public, with the same values.
  await studentPage.reload()
  await studentPage.getByPlaceholder('Search by title or keywords...').fill(tag)
  await studentPage.getByPlaceholder('Search by title or keywords...').press('Enter')
  await expect(studentPage.getByText(job.title).first()).toBeVisible()
  await e.shot(studentPage, 'student portal: the approved job is listed')
  await studentPage.getByText(job.title).first().click()
  await expect(studentPage.getByText(job.description).first()).toBeVisible()
  await expect(studentPage.getByText(job.location).first()).toBeVisible()
  await e.shot(studentPage, 'student portal: job detail shows the stored values')

  const detail = await callApi(request, e, 'student API: job detail', 'GET', `/student/jobs/${doc._id}`, { token: student.token })
  expect(detail.body).toMatchObject({ title: job.title, description: job.description, requirements: job.requirements, location: job.location, jobType: job.jobType, salaryRange: job.salaryRange })
  const listed = await callApi(request, e, 'student API: search for the job after approval', 'GET', `/student/jobs?search=${tag}`, { token: student.token })
  expect(JSON.stringify(listed.body)).toContain(job.title)

  const publicContext = await browser.newContext()
  const publicPage = await publicContext.newPage()
  await publicPage.goto(`${PORTALS.student}/jobs`)
  await publicPage.getByPlaceholder('Job title, keyword, or company...').fill(tag)
  await publicPage.getByPlaceholder('Job title, keyword, or company...').press('Enter')
  await expect(publicPage.getByText(job.title).first()).toBeVisible()
  await e.shot(publicPage, 'public jobs page (no login): the approved job is listed')

  await companyContext.close()
  await studentContext.close()
  await adminContext.close()
  await publicContext.close()
})

test('TC-2.4-2: pending, rejected, closed and unpublished jobs are not visible to students or the public; the approved control is', async ({ browser, request, ev }) => {
  const e = ev('AC-2.4', 'TC-2.4-2', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const student = await makeStudent(request, e)
  const tag = crypto.randomBytes(3).toString('hex')

  const make = (kind: string) => createJob(request, e, company.token, `${kind} ${tag}`)
  const approvedJob = await make('approved')
  const pendingJob = await make('pending')
  const rejectedJob = await make('rejected')
  const closedJob = await make('closed')
  const unpublishedJob = await make('unpublished')

  await approveJob(request, e, admin, approvedJob.id)
  await approveJob(request, e, admin, closedJob.id)
  await approveJob(request, e, admin, unpublishedJob.id)
  const rejected = await callApi(request, e, 'setup: admin rejects a job with a reason', 'PATCH', `/admin/jobs/${rejectedJob.id}`, { token: admin, body: { status: 'rejected', rejectionReason: 'QA: incomplete posting' } })
  expect(rejected.status).toBe(200)
  expect((await callApi(request, e, 'setup: company closes a job', 'PATCH', `/company/jobs/${closedJob.id}/close`, { token: company.token })).status).toBe(200)
  expect((await callApi(request, e, 'setup: company unpublishes a job', 'PATCH', `/company/jobs/${unpublishedJob.id}/unpublish`, { token: company.token })).status).toBe(200)

  const states = Object.fromEntries(
    [approvedJob, pendingJob, rejectedJob, closedJob, unpublishedJob].map((j) => [j.title, (dbFind<JobDoc>('jobpostings', { _id: { $oid: j.id } }).docs[0] as JobDoc).status]),
  )
  await e.db('stored status of every job', states)
  expect(Object.values(states).sort()).toEqual(['approved', 'closed', 'pending', 'rejected', 'unpublished'])

  // API: the student list contains only the approved job; the others are 404 for a non-applicant.
  const list = await callApi(request, e, 'student API: list filtered to this run', 'GET', `/student/jobs?search=${tag}`, { token: student.token })
  const text = JSON.stringify(list.body)
  expect(text).toContain(approvedJob.title)
  for (const hidden of [pendingJob, rejectedJob, closedJob, unpublishedJob]) {
    expect(text, `${hidden.title} must not be listed`).not.toContain(hidden.title)
    const detail = await callApi(request, e, `student API: detail of "${hidden.title.split(' ')[1]}" job`, 'GET', `/student/jobs/${hidden.id}`, { token: student.token })
    expect(detail.status).toBe(404)
    const anonymous = await callApi(request, e, `anonymous API: detail of "${hidden.title.split(' ')[1]}" job`, 'GET', `/student/jobs/${hidden.id}`)
    expect(anonymous.status).toBe(404)
  }
  expect((await callApi(request, e, 'student API: the approved job detail (control)', 'GET', `/student/jobs/${approvedJob.id}`, { token: student.token })).status).toBe(200)

  // The company sees the stored rejection reason on its own rejected job.
  const own = await callApi(request, e, "company API: its rejected job", 'GET', `/company/jobs/${rejectedJob.id}`, { token: company.token })
  expect(JSON.stringify(own.body)).toContain('QA: incomplete posting')

  // UI: the student portal and the public page list only the approved job.
  const studentContext = await browser.newContext()
  const page = await studentContext.newPage()
  await loginOnPortal(page, 'student', student.identity.username, student.identity.password)
  await expect(page).toHaveURL(/\/dashboard/)
  await page.goto(`${PORTALS.student}/student/jobs`)
  await page.getByPlaceholder('Search by title or keywords...').fill(tag)
  await page.getByPlaceholder('Search by title or keywords...').press('Enter')
  await expect(page.getByText(approvedJob.title).first()).toBeVisible()
  for (const hidden of [pendingJob, rejectedJob, closedJob, unpublishedJob]) {
    await expect(page.getByText(hidden.title)).toHaveCount(0)
  }
  await e.shot(page, 'student portal: only the approved job is listed among five jobs of this run')

  const publicContext = await browser.newContext()
  const publicPage = await publicContext.newPage()
  await publicPage.goto(`${PORTALS.student}/jobs`)
  await publicPage.getByPlaceholder('Job title, keyword, or company...').fill(tag)
  await publicPage.getByPlaceholder('Job title, keyword, or company...').press('Enter')
  await expect(publicPage.getByText(approvedJob.title).first()).toBeVisible()
  for (const hidden of [pendingJob, rejectedJob, closedJob, unpublishedJob]) {
    await expect(publicPage.getByText(hidden.title)).toHaveCount(0)
  }
  await e.shot(publicPage, 'public jobs page: only the approved job is listed')

  await studentContext.close()
  await publicContext.close()
})
