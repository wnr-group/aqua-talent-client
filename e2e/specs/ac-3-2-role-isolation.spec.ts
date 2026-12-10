import { test, expect, newStudent, newCompany, callApi, loginToken, adminCredentials, createApprovedCompany } from '../support/fixtures'
import type { Page } from '@playwright/test'
import { PORTALS, TOKEN_KEY } from '../support/env'
import { companyState, userState } from '../support/db'

// AC-3.2: role isolation is enforced by the BACKEND with genuine tokens of each role (TC-3.2-1),
// and the portals also redirect a wrong-role user (TC-3.2-2). Hiding a navigation item or a
// frontend redirect alone is never accepted as authorization: the API status and body decide.

interface Tokens {
  student: string
  company: string
  admin: string
}

test('TC-3.2-1: every role is refused on the other roles endpoints by the backend, with genuine tokens', async ({ request, ev }) => {
  const e = ev('AC-3.2', 'TC-3.2-1', ['api', 'db'])
  const student = newStudent()
  const company = newCompany()
  const admin = adminCredentials()

  await callApi(request, e, 'setup: register the student', 'POST', '/auth/register/student', {
    body: { fullName: student.fullName, username: student.username, email: student.email, password: student.password, confirmPassword: student.password, studentId: student.studentId, isDGShipping: 'no' },
  })
  const adminToken = await loginToken(request, null, '', admin.username, admin.password, 'admin')
  await createApprovedCompany(request, e, company, adminToken, (u) => companyState(u).companyId)

  const tokens: Tokens = {
    student: await loginToken(request, e, 'genuine student token (login API)', student.username, student.password, 'student'),
    company: await loginToken(request, e, 'genuine company token (login API)', company.username, company.password, 'company'),
    admin: adminToken,
  }

  await e.db('the three accounts behind the tokens', {
    student: userState(student.username),
    company: companyState(company.username),
    admin: userState(admin.username),
  })

  // Positive controls: each token works on its OWN role's endpoint.
  const own = [
    ['student', '/student/profile'],
    ['company', '/company/profile'],
    ['admin', '/admin/students'],
  ] as const

  for (const [role, path] of own) {
    const result = await callApi(request, e, `control: ${role} token on its own endpoint ${path}`, 'GET', path, { token: tokens[role] })
    expect(result.status, `${role} on ${path}`).toBe(200)
  }

  // Cross-role attempts: the backend must answer 403 (authenticated, wrong role).
  const forbidden: Array<[keyof Tokens, 'GET' | 'POST', string]> = [
    ['student', 'GET', '/admin/dashboard'],
    ['student', 'GET', '/admin/students'],
    ['student', 'GET', '/company/dashboard'],
    ['student', 'GET', '/company/jobs'],
    ['company', 'GET', '/student/profile'],
    ['company', 'GET', '/student/applications'],
    ['company', 'GET', '/admin/companies'],
    ['company', 'POST', '/payments/jobs-addon/create-order'],
    ['admin', 'GET', '/student/profile'],
    ['admin', 'GET', '/company/profile'],
    ['admin', 'POST', '/payments/jobs-addon/create-order'],
  ]

  for (const [role, method, path] of forbidden) {
    const result = await callApi(request, e, `${role} token refused on ${method} ${path}`, method, path, { token: tokens[role] })
    expect(result.status, `${role} token on ${method} ${path} must be 403`).toBe(403)
  }

  // No token: 401. A malformed token: 401.
  for (const path of ['/admin/dashboard', '/company/dashboard', '/student/profile']) {
    const result = await callApi(request, e, `no token on GET ${path}`, 'GET', path)
    expect(result.status, `no token on ${path}`).toBe(401)
  }

  const malformed = await callApi(request, e, 'malformed token on GET /student/profile', 'GET', '/student/profile', { token: 'not.a.real.jwt' })
  expect(malformed.status).toBe(401)
})

// Puts a genuine token of one role into the localStorage of a portal of another role.
async function visitWithToken(page: Page, portal: keyof typeof PORTALS, token: string, targetPath: string): Promise<void> {
  await page.goto(`${PORTALS[portal]}/login`)
  await page.evaluate(([key, value]) => localStorage.setItem(key as string, value as string), [TOKEN_KEY, token])
  await page.goto(`${PORTALS[portal]}${targetPath}`)
}

test('TC-3.2-2: the portals send a wrong-role user away and never show another role portal', async ({ browser, request, ev }) => {
  const e = ev('AC-3.2', 'TC-3.2-2', ['screenshot', 'api'])
  const student = newStudent()
  const company = newCompany()
  const admin = adminCredentials()

  await callApi(request, e, 'setup: register the student', 'POST', '/auth/register/student', {
    body: { fullName: student.fullName, username: student.username, email: student.email, password: student.password, confirmPassword: student.password, studentId: student.studentId, isDGShipping: 'no' },
  })
  const adminToken = await loginToken(request, null, '', admin.username, admin.password, 'admin')
  await createApprovedCompany(request, e, company, adminToken, (u) => companyState(u).companyId)

  const studentToken = await loginToken(request, null, '', student.username, student.password, 'student')
  const companyToken = await loginToken(request, null, '', company.username, company.password, 'company')

  // The tokens are genuine and carry the roles we claim (backend answer for each).
  for (const [label, token] of [['student', studentToken], ['company', companyToken], ['admin', adminToken]] as const) {
    const me = await callApi(request, e, `${label} token: GET /auth/me`, 'GET', '/auth/me', { token })
    expect(me.status).toBe(200)
    expect((me.body as { userType?: string }).userType).toBe(label)
  }

  const cases: Array<{ name: string; portal: keyof typeof PORTALS; token: string; path: string; expectUrl: RegExp }> = [
    { name: 'student token on the company portal', portal: 'company', token: studentToken, path: '/', expectUrl: /localhost:5174\/login/ },
    { name: 'student token on the admin portal', portal: 'admin', token: studentToken, path: '/', expectUrl: /localhost:5175\/login/ },
    { name: 'company token on the admin portal', portal: 'admin', token: companyToken, path: '/', expectUrl: /localhost:5175\/login/ },
    { name: 'admin token on the company portal', portal: 'company', token: adminToken, path: '/', expectUrl: /localhost:5174\/login/ },
    { name: 'company token on the student portal', portal: 'student', token: companyToken, path: '/dashboard', expectUrl: /localhost:5174/ },
    { name: 'admin token on the student portal', portal: 'student', token: adminToken, path: '/dashboard', expectUrl: /localhost:5175/ },
  ]

  for (const c of cases) {
    const context = await browser.newContext()
    const page = await context.newPage()

    await visitWithToken(page, c.portal, c.token, c.path)
    await expect(page).toHaveURL(c.expectUrl)
    await e.shot(page, c.name)

    await context.close()
  }
})
