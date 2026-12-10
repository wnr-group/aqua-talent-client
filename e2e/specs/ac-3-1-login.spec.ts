import { test, expect, newStudent, newCompany, loginOnPortal, callApi, loginToken, adminCredentials, createApprovedCompany } from '../support/fixtures'
import { PORTALS, TOKEN_KEY } from '../support/env'
import { companyState, userState } from '../support/db'

// AC-3.1: each role logs in through its own portal; a wrong password, a wrong user type and an
// unknown user are refused with a generic message and NO token is ever issued. API status/body and
// the database are checked alongside the browser.

async function storedToken(page: import('@playwright/test').Page): Promise<string | null> {
  return page.evaluate((k) => localStorage.getItem(k), TOKEN_KEY)
}

test('TC-3.1-1: student, company and admin each log in through their own portal and receive a session', async ({ browser, request, ev }) => {
  const e = ev('AC-3.1', 'TC-3.1-1', ['screenshot', 'api', 'db'])
  const student = newStudent()
  const company = newCompany()
  const admin = adminCredentials()

  // Fixtures: a registered student and an approved company (admin token is genuine).
  expect(
    (
      await callApi(request, e, 'setup: register the student', 'POST', '/auth/register/student', {
        body: { fullName: student.fullName, username: student.username, email: student.email, password: student.password, confirmPassword: student.password, studentId: student.studentId, isDGShipping: 'no' },
      })
    ).status,
  ).toBe(201)

  const adminToken = await loginToken(request, null, '', admin.username, admin.password, 'admin')
  await createApprovedCompany(request, e, company, adminToken, (u) => companyState(u).companyId)

  const roles = [
    { name: 'student', portal: 'student' as const, user: student.username, pass: student.password, userType: 'student' as const },
    { name: 'company', portal: 'company' as const, user: company.username, pass: company.password, userType: 'company' as const },
    { name: 'admin', portal: 'admin' as const, user: admin.username, pass: admin.password, userType: 'admin' as const },
  ]

  for (const role of roles) {
    const context = await browser.newContext()
    const page = await context.newPage()

    await page.goto(`${PORTALS[role.portal]}/login`)
    await e.shot(page, `${role.name} portal: login page`)

    await loginOnPortal(page, role.portal, role.user, role.pass)
    await expect(page).not.toHaveURL(/\/login/)
    await expect.poll(() => storedToken(page)).toBeTruthy()
    await e.shot(page, `${role.name} portal: logged in`)

    // Backend result for the same credentials (the deciding evidence): 200, a token, the right role.
    const login = await callApi(request, e, `${role.name}: login API`, 'POST', '/auth/login', {
      body: { username: role.user, password: role.pass, userType: role.userType },
    })
    const body = login.body as { token?: string; user?: { userType?: string } }
    expect(login.status).toBe(200)
    expect(body.token).toBeTruthy()
    expect(body.user?.userType).toBe(role.userType)

    const state = role.userType === 'company' ? companyState(role.user) : userState(role.user)
    await e.db(`${role.name}: stored account`, state)
    expect((state as { isActive?: boolean | null }).isActive).toBe(true)

    await context.close()
  }
})

test('TC-3.1-2: wrong password, wrong user type and unknown user are refused with no token', async ({ browser, request, ev }) => {
  const e = ev('AC-3.1', 'TC-3.1-2', ['screenshot', 'api', 'db'])
  const student = newStudent()

  expect(
    (
      await callApi(request, e, 'setup: register the student', 'POST', '/auth/register/student', {
        body: { fullName: student.fullName, username: student.username, email: student.email, password: student.password, confirmPassword: student.password, studentId: student.studentId, isDGShipping: 'no' },
      })
    ).status,
  ).toBe(201)

  const before = userState(student.username)

  // 1. Wrong password through the UI.
  const context = await browser.newContext()
  const page = await context.newPage()
  await loginOnPortal(page, 'student', student.username, 'definitely-not-the-password')
  await expect(page.getByText('Invalid credentials').first()).toBeVisible()
  await expect(page).toHaveURL(/\/login/)
  expect(await storedToken(page)).toBeNull()
  await e.shot(page, 'UI: wrong password refused, still on the login page, no session')

  // 2. Unknown user through the UI.
  await loginOnPortal(page, 'student', `${student.username}_nobody`, student.password)
  await expect(page.getByText('Invalid credentials').first()).toBeVisible()
  expect(await storedToken(page)).toBeNull()
  await e.shot(page, 'UI: unknown user refused, no session')

  // 3. Valid student credentials presented on the company portal (the wrong user type).
  const companyContext = await browser.newContext()
  const companyPage = await companyContext.newPage()
  await loginOnPortal(companyPage, 'company', student.username, student.password)
  await expect(companyPage.getByText('Invalid credentials').first()).toBeVisible()
  expect(await storedToken(companyPage)).toBeNull()
  await e.shot(companyPage, 'UI: student credentials on the company portal refused, no session')

  // The backend answers the same way, and its body carries no token.
  const wrongPassword = await callApi(request, e, 'API: wrong password', 'POST', '/auth/login', {
    body: { username: student.username, password: 'definitely-not-the-password', userType: 'student' },
  })
  const unknownUser = await callApi(request, e, 'API: unknown user', 'POST', '/auth/login', {
    body: { username: `${student.username}_nobody`, password: student.password, userType: 'student' },
  })
  const wrongType = await callApi(request, e, 'API: right credentials, wrong user type', 'POST', '/auth/login', {
    body: { username: student.username, password: student.password, userType: 'company' },
  })

  for (const result of [wrongPassword, unknownUser, wrongType]) {
    expect(result.status).toBe(401)
    expect((result.body as { token?: string }).token, 'a failed login must never issue a token').toBeUndefined()
  }

  // Failed logins change nothing in the database.
  const after = userState(student.username)
  await e.db('student account before and after the failed logins (unchanged)', { before, after })
  expect(after).toEqual(before)

  await context.close()
  await companyContext.close()
})
