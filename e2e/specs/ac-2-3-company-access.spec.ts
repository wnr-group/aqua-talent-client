import { test, expect, loginOnPortal, callApi } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { dbFind } from '../support/db'
import { adminToken, makeStudent, makeApprovedCompany, createJob, approveJob, apply, applicationId, adminReview, studentDocId } from '../support/world'
import type { Actor } from '../support/world'
import type { StudentIdentity } from '../support/fixtures'

// AC-2.3 (mandatory security criterion): a company may open a student's profile ONLY when that student
// has an application to one of ITS OWN jobs in status reviewed or hired. Every other case (pending,
// rejected, never applied, an application to another company) must be refused BY THE BACKEND. The API
// status is the deciding evidence; the browser shows what an eligible company actually sees.

interface Profile {
  fullName: string
  email: string
  bio: string | null
  location: string | null
}

test('TC-2.3-1: a company sees a student profile only through its own reviewed or hired applications; every other case is refused by the API', async ({ browser, request, ev }) => {
  const e = ev('AC-2.3', 'TC-2.3-1', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const companyA = await makeApprovedCompany(request, e, admin)
  const companyB = await makeApprovedCompany(request, e, admin)

  const jobA = await createJob(request, e, companyA.token, 'access-A')
  const jobB = await createJob(request, e, companyB.token, 'access-B')
  await approveJob(request, e, admin, jobA.id)
  await approveJob(request, e, admin, jobB.id)

  const cast: Record<string, Actor<StudentIdentity>> = {}
  for (const name of ['pending', 'reviewed', 'hired', 'rejected', 'none', 'otherCompany']) {
    cast[name] = await makeStudent(request, e)
    await callApi(request, e, `setup: ${name} student saves bio and location`, 'PATCH', '/student/profile', {
      token: cast[name]!.token,
      body: { bio: `QA bio of the ${name} student`, location: `QA city ${name}` },
    })
  }

  // Applications: four to company A's job, one to company B's job; "none" never applies.
  for (const name of ['pending', 'reviewed', 'hired', 'rejected']) {
    expect(await apply(request, e, cast[name]!.token, jobA.id, `${name} student applies to company A`)).toBe(201)
  }
  expect(await apply(request, e, cast['otherCompany']!.token, jobB.id, 'otherCompany student applies to company B')).toBe(201)

  const appOf = (name: string, jobId: string) => applicationId(cast[name]!.identity.username, jobId)

  // Admin review: reviewed + hired candidates are approved, "rejected" is rejected, "pending" is left alone.
  await adminReview(request, e, admin, appOf('reviewed', jobA.id), 'reviewed')
  await adminReview(request, e, admin, appOf('hired', jobA.id), 'reviewed')
  await adminReview(request, e, admin, appOf('rejected', jobA.id), 'rejected', 'QA: not suitable')
  await adminReview(request, e, admin, appOf('otherCompany', jobB.id), 'reviewed')

  // Company A moves the "hired" candidate through its workflow to hired.
  const hiredApp = appOf('hired', jobA.id)
  const step = (label: string, body: Record<string, unknown>) =>
    callApi(request, e, `setup: company A ${label}`, 'PATCH', `/company/applications/${hiredApp}`, { token: companyA.token, body })
  expect((await step('schedules an interview', { status: 'interview_scheduled', interviewDate: new Date(Date.now() + 7 * 86400000).toISOString(), interviewNotes: 'QA' })).status).toBe(200)
  expect((await step('extends an offer', { status: 'offer_extended', offerDetails: 'QA offer' })).status).toBe(200)
  expect((await step('hires the candidate', { status: 'hired' })).status).toBe(200)

  // Database truth for every candidate before any access is tried.
  const statusOf = (name: string): string | null => {
    const doc = dbFind<{ status: string }>('applications', { studentId: { $oid: studentDocId(cast[name]!.identity.username) } }).docs[0]
    return doc ? doc.status : null
  }
  const statuses = Object.fromEntries(Object.keys(cast).map((n) => [n, statusOf(n)]))
  await e.db('application status of every candidate (database)', statuses)
  expect(statuses).toEqual({ pending: 'pending', reviewed: 'reviewed', hired: 'hired', rejected: 'rejected', none: null, otherCompany: 'reviewed' })

  const view = (label: string, as: string, name: string) =>
    callApi(request, e, label, 'GET', `/company/students/${studentDocId(cast[name]!.identity.username)}`, { token: as })

  // ALLOWED: reviewed and hired students of the company's own jobs; the data equals what the student saved.
  for (const name of ['reviewed', 'hired']) {
    const res = await view(`company A views the ${name} student`, companyA.token, name)
    expect(res.status).toBe(200)
    const body = res.body as Profile
    expect(body).toMatchObject({ fullName: cast[name]!.identity.fullName, email: cast[name]!.identity.email.toLowerCase(), bio: `QA bio of the ${name} student`, location: `QA city ${name}` })
  }

  // REFUSED by the backend: pending, rejected, never applied, and another company's applicant.
  for (const name of ['pending', 'rejected', 'none', 'otherCompany']) {
    const res = await view(`company A views the ${name} student (must be refused)`, companyA.token, name)
    expect(res.status, `${name} must be refused`).toBe(403)
    expect(JSON.stringify(res.body)).not.toContain(cast[name]!.identity.email)
  }

  // Company B: refused for company A's reviewed student, allowed for its own reviewed applicant.
  expect((await view("company B views company A's reviewed student (must be refused)", companyB.token, 'reviewed')).status).toBe(403)
  expect((await view('company B views its own reviewed applicant', companyB.token, 'otherCompany')).status).toBe(200)

  // Other roles and malformed requests.
  const id = studentDocId(cast['reviewed']!.identity.username)
  expect((await callApi(request, e, 'a student token on the company student view', 'GET', `/company/students/${id}`, { token: cast['reviewed']!.token })).status).toBe(403)
  expect((await callApi(request, e, 'no token on the company student view', 'GET', `/company/students/${id}`)).status).toBe(401)
  expect((await callApi(request, e, 'malformed student id', 'GET', '/company/students/not-an-id', { token: companyA.token })).status).toBe(400)

  // UI: what company A actually sees. Only reviewed and hired applicants are listed, and the profile opens.
  const context = await browser.newContext()
  const page = await context.newPage()
  await loginOnPortal(page, 'company', companyA.identity.username, companyA.identity.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.company}/applications`)
  await expect(page.getByText(cast['reviewed']!.identity.fullName).first()).toBeVisible()
  await expect(page.getByText(cast['hired']!.identity.fullName).first()).toBeVisible()
  await expect(page.getByText(cast['pending']!.identity.fullName)).toHaveCount(0)
  await expect(page.getByText(cast['rejected']!.identity.fullName)).toHaveCount(0)
  await e.shot(page, 'company A portal: only reviewed and hired applicants are listed')

  await page.getByRole('heading', { name: cast['reviewed']!.identity.fullName }).locator('xpath=ancestor::div[contains(@class,"flex-1")]').getByRole('button', { name: 'View Full Profile' }).click()
  await expect(page.getByText('QA bio of the reviewed student').first()).toBeVisible()
  await expect(page.getByText('QA city reviewed').first()).toBeVisible()
  await e.shot(page, 'company A portal: the eligible applicant profile opens and shows the saved data')
  await context.close()
})
