import { test, expect, loginOnPortal, callApi, adminCredentials } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { dbCount } from '../support/db'
import { adminToken, makeStudent, makeApprovedCompany, createJob, approveJob, apply, applicationId, adminReview } from '../support/world'

// AC-6.1: the admin dashboard and the company, job, application and student lists show data that matches
// the database: the counts, and the records with their statuses. API numbers are compared with direct
// database counts, and the real dashboard shows the same numbers.

interface Dashboard {
  pendingCompanies: number
  totalCompanies: number
  pendingJobs: number
  activeJobs: number
  totalJobs: number
  totalStudents: number
  totalApplications: number
  totalHires: number
}

function totalOf(body: unknown): number | undefined {
  const b = body as { pagination?: { total?: number }; total?: number }
  return b.pagination?.total ?? b.total
}

test('TC-6.1-1: the dashboard numbers and the four lists match the database', async ({ browser, request, ev }) => {
  const e = ev('AC-6.1', 'TC-6.1-1', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const adminLogin = adminCredentials()

  // Fresh data in known states, created through the real APIs: a pending company, an approved company with an
  // approved job, and a student whose application the admin has reviewed.
  const company = await makeApprovedCompany(request, e, admin)
  const job = await createJob(request, e, company.token, 'dashboard')
  await approveJob(request, e, admin, job.id)
  const student = await makeStudent(request, e)
  expect(await apply(request, e, student.token, job.id)).toBe(201)
  const appId = applicationId(student.identity.username, job.id)
  expect((await adminReview(request, e, admin, appId, 'reviewed')).status).toBe(200)
  await createJob(request, e, company.token, 'dashboard-pending') // stays pending

  // Database truth.
  const db = {
    totalCompanies: dbCount('companies'),
    pendingCompanies: dbCount('companies', { status: 'pending' }),
    totalJobs: dbCount('jobpostings'),
    pendingJobs: dbCount('jobpostings', { status: 'pending' }),
    approvedJobs: dbCount('jobpostings', { status: 'approved' }),
    totalStudents: dbCount('students'),
    totalApplications: dbCount('applications'),
    totalHires: dbCount('applications', { status: 'hired' }),
  }
  await e.db('database counts', db)

  // API dashboard equals the database.
  const dashboard = await callApi(request, e, 'admin API: dashboard', 'GET', '/admin/dashboard', { token: admin })
  const d = dashboard.body as Dashboard
  expect(dashboard.status).toBe(200)
  expect({ totalCompanies: d.totalCompanies, pendingCompanies: d.pendingCompanies, totalJobs: d.totalJobs, pendingJobs: d.pendingJobs, totalStudents: d.totalStudents, totalApplications: d.totalApplications, totalHires: d.totalHires }).toEqual({
    totalCompanies: db.totalCompanies, pendingCompanies: db.pendingCompanies, totalJobs: db.totalJobs, pendingJobs: db.pendingJobs, totalStudents: db.totalStudents, totalApplications: db.totalApplications, totalHires: db.totalHires,
  })
  expect(d.activeJobs, 'active jobs equals the approved jobs in the database').toBe(db.approvedJobs)

  // The four list endpoints report totals equal to the database.
  const lists: Array<[string, string, number]> = [
    ['companies', '/admin/companies?limit=1', db.totalCompanies],
    ['jobs', '/admin/jobs?limit=1', db.totalJobs],
    ['applications', '/admin/applications?limit=1', db.totalApplications],
    ['students', '/admin/students?limit=1', db.totalStudents],
  ]

  for (const [name, path, expected] of lists) {
    const res = await callApi(request, e, `admin API: ${name} list total`, 'GET', path, { token: admin })
    expect(res.status).toBe(200)
    expect(totalOf(res.body), `${name} list total`).toBe(expected)
  }

  // The real dashboard shows the same numbers.
  const context = await browser.newContext()
  const page = await context.newPage()
  await loginOnPortal(page, 'admin', adminLogin.username, adminLogin.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.admin}/`)
  const figure = (label: string) => page.locator(`p:text-is("${label}")`).first().locator('xpath=following-sibling::p[1]')
  await expect(figure('Pending Companies')).toHaveText(String(db.pendingCompanies))
  await expect(figure('Pending Jobs')).toHaveText(String(db.pendingJobs))
  await expect(figure('Companies')).toHaveText(String(db.totalCompanies))
  await expect(figure('Students')).toHaveText(String(db.totalStudents))
  await expect(figure('Total Jobs')).toHaveText(String(db.totalJobs))
  await expect(figure('Total Applications')).toHaveText(String(db.totalApplications))
  await expect(figure('Successful Hires')).toHaveText(String(db.totalHires))
  await e.shot(page, 'admin portal: dashboard figures equal the database counts')

  // The lists show the new records with their statuses.
  await page.goto(`${PORTALS.admin}/companies`)
  await page.getByPlaceholder('Search by name, email...').fill(company.identity.companyName)
  const companyRow = page.getByRole('row').filter({ hasText: company.identity.companyName })
  await expect(companyRow).toBeVisible()
  await expect(companyRow.getByText(/approved/i).first()).toBeVisible()
  await e.shot(page, 'admin portal: companies list shows the approved company')

  await page.goto(`${PORTALS.admin}/jobs`)
  await page.getByRole('button', { name: 'Approved', exact: true }).click()
  await page.getByPlaceholder('Search by title or description...').fill(job.title)
  await expect(page.getByRole('button', { name: job.title })).toBeVisible()
  await e.shot(page, 'admin portal: jobs list shows the approved job')

  await page.goto(`${PORTALS.admin}/applications`)
  await page.getByPlaceholder('Search student name, email, job...').fill(student.identity.fullName)
  await expect(page.getByText(student.identity.fullName).first()).toBeVisible()
  await e.shot(page, 'admin portal: applications list shows the reviewed application')

  await page.goto(`${PORTALS.admin}/students?search=${student.identity.username}`)
  await expect(page.getByText(student.identity.fullName).first()).toBeVisible()
  await e.shot(page, 'admin portal: students list shows the student')
  await context.close()
})
