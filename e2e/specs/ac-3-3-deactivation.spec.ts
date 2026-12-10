import { test, expect, newStudent, newCompany, loginOnPortal, callApi, adminCredentials, loginToken, createApprovedCompany } from '../support/fixtures'
import { PORTALS, TOKEN_KEY } from '../support/env'
import { userState, userIds, companyState } from '../support/db'

// AC-3.3 (mandatory): when an admin deactivates a student through the admin portal, new logins are
// refused AND the student's EXISTING session (same JWT) is rejected on the very next protected
// request; reactivation restores access with the same JWT. The deciding evidence is the API status
// and body for the same token, the database flag, and the screenshots of both portals.
//
// Known UI limitation (recorded, not claimed as passed): a suspended user with an already-open page
// is only signed out when the next API request happens (here, a reload).

test('TC-3.3-1: admin suspends a student; the existing session is rejected on the next request; reactivation restores the same JWT', async ({ browser, request, ev }) => {
  const e = ev('AC-3.3', 'TC-3.3-1', ['screenshot', 'api', 'db'])
  const student = newStudent()
  const admin = adminCredentials()

  // Setup: the student exists.
  const created = await callApi(request, e, 'setup: register the student', 'POST', '/auth/register/student', {
    body: {
      fullName: student.fullName,
      username: student.username,
      email: student.email,
      password: student.password,
      confirmPassword: student.password,
      studentId: student.studentId,
      isDGShipping: 'no',
    },
  })
  expect(created.status).toBe(201)

  const ids = userIds(student.username)
  expect(ids.studentDocId).toBeTruthy()

  // The student logs in on the student portal and holds a session.
  const studentContext = await browser.newContext()
  const studentPage = await studentContext.newPage()
  await loginOnPortal(studentPage, 'student', student.username, student.password)
  await expect(studentPage).toHaveURL(/\/dashboard/)
  await e.shot(studentPage, 'student portal: logged in before suspension')

  const token = await studentPage.evaluate((k) => localStorage.getItem(k), TOKEN_KEY)
  expect(token, 'the student holds a session token').toBeTruthy()

  const before = await callApi(request, e, 'same JWT before suspension: GET /auth/me', 'GET', '/auth/me', { token: token as string })
  expect(before.status).toBe(200)

  // The admin finds the student and suspends the account through the admin portal.
  const adminContext = await browser.newContext()
  const adminPage = await adminContext.newPage()
  await loginOnPortal(adminPage, 'admin', admin.username, admin.password)
  await expect(adminPage).not.toHaveURL(/\/login/)
  await e.shot(adminPage, 'admin portal: logged in')

  await adminPage.goto(`${PORTALS.admin}/students?search=${student.username}`)
  await expect(adminPage.getByText(student.username).first()).toBeVisible()
  await e.shot(adminPage, 'admin portal: student found in the list')

  await adminPage.goto(`${PORTALS.admin}/students/${ids.studentDocId}`)
  await adminPage.getByRole('button', { name: 'Suspend Account' }).click()
  await e.shot(adminPage, 'admin portal: confirmation dialog')
  await adminPage.getByRole('button', { name: 'Yes, Suspend' }).click()
  await expect(adminPage.getByText('Suspended').first()).toBeVisible()
  await e.shot(adminPage, 'admin portal: account shown as Suspended')

  const suspended = userState(student.username)
  await e.db('user record after suspension', suspended)
  expect(suspended.isActive).toBe(false)

  // The SAME JWT is rejected on the very next protected request: backend authorization result.
  const me = await callApi(request, e, 'same JWT after suspension: GET /auth/me', 'GET', '/auth/me', { token: token as string })
  const profile = await callApi(request, e, 'same JWT after suspension: GET /student/profile', 'GET', '/student/profile', { token: token as string })
  expect(me.status).toBe(403)
  expect((me.body as { code?: string }).code).toBe('ACCOUNT_SUSPENDED')
  expect(profile.status).toBe(403)
  expect((profile.body as { code?: string }).code).toBe('ACCOUNT_SUSPENDED')

  // What the student sees on the next request from the open page (a reload): sent back to login.
  await studentPage.reload()
  await expect(studentPage).toHaveURL(/\/login/)
  await e.shot(studentPage, 'student portal: existing session rejected on the next request (sent to login)')

  // A new login attempt is refused with the suspension message.
  await loginOnPortal(studentPage, 'student', student.username, student.password)
  await expect(studentPage.getByText(/suspended/i).first()).toBeVisible()
  await e.shot(studentPage, 'student portal: new login refused with the suspension message')
  const blockedLogin = await callApi(request, e, 'new login while suspended', 'POST', '/auth/login', {
    body: { username: student.username, password: student.password, userType: 'student' },
  })
  expect(blockedLogin.status).toBe(403)

  // Reactivation through the admin portal.
  await adminPage.reload()
  await adminPage.getByRole('button', { name: 'Reactivate Account' }).click()
  await adminPage.getByRole('button', { name: 'Yes, Reactivate' }).click()
  await expect(adminPage.getByText('Active').first()).toBeVisible()
  await e.shot(adminPage, 'admin portal: account reactivated')

  const reactivated = userState(student.username)
  await e.db('user record after reactivation', reactivated)
  expect(reactivated.isActive).toBe(true)

  // The very same JWT works again, and the student can sign in again through the UI.
  const restored = await callApi(request, e, 'same JWT after reactivation: GET /auth/me', 'GET', '/auth/me', { token: token as string })
  expect(restored.status).toBe(200)

  await loginOnPortal(studentPage, 'student', student.username, student.password)
  await expect(studentPage).toHaveURL(/\/dashboard/)
  await e.shot(studentPage, 'student portal: logged in again after reactivation')

  await studentContext.close()
  await adminContext.close()
})

test('TC-3.3-2: admin suspends a company; the existing session is rejected on the next request; reactivation restores the same JWT', async ({ browser, request, ev }) => {
  const e = ev('AC-3.3', 'TC-3.3-2', ['screenshot', 'api', 'db'])
  const company = newCompany()
  const admin = adminCredentials()

  // Setup: an approved company (registered through the API, approved with a genuine admin token).
  const adminToken = await loginToken(request, null, '', admin.username, admin.password, 'admin')
  await createApprovedCompany(request, e, company, adminToken, (u) => companyState(u).companyId)

  // The company logs in on the company portal and holds a session.
  const companyContext = await browser.newContext()
  const companyPage = await companyContext.newPage()
  await loginOnPortal(companyPage, 'company', company.username, company.password)
  await expect(companyPage).not.toHaveURL(/\/login/)
  await e.shot(companyPage, 'company portal: logged in before suspension')

  const token = await companyPage.evaluate((k) => localStorage.getItem(k), TOKEN_KEY)
  expect(token, 'the company holds a session token').toBeTruthy()

  const before = await callApi(request, e, 'same JWT before suspension: GET /company/profile', 'GET', '/company/profile', { token: token as string })
  expect(before.status).toBe(200)

  // The admin suspends the company from the companies list.
  const adminContext = await browser.newContext()
  const adminPage = await adminContext.newPage()
  await loginOnPortal(adminPage, 'admin', admin.username, admin.password)
  await expect(adminPage).not.toHaveURL(/\/login/)

  await adminPage.goto(`${PORTALS.admin}/companies`)
  await adminPage.getByPlaceholder('Search by name, email...').fill(company.companyName)
  const row = adminPage.getByRole('row').filter({ hasText: company.companyName })
  await expect(row).toBeVisible()
  await e.shot(adminPage, 'admin portal: company found in the list, Active')

  await row.getByRole('button', { name: 'Suspend' }).click()
  await e.shot(adminPage, 'admin portal: suspend confirmation dialog')
  await adminPage.getByRole('button', { name: 'Yes, Suspend' }).click()
  await expect(row.getByText('Suspended')).toBeVisible()
  await e.shot(adminPage, 'admin portal: company shown as Suspended')

  const suspended = companyState(company.username)
  await e.db('company account after suspension', suspended)
  expect(suspended.isActive).toBe(false)

  // The SAME JWT is rejected on the very next protected request: backend authorization result.
  const me = await callApi(request, e, 'same JWT after suspension: GET /auth/me', 'GET', '/auth/me', { token: token as string })
  const profile = await callApi(request, e, 'same JWT after suspension: GET /company/profile', 'GET', '/company/profile', { token: token as string })
  expect(me.status).toBe(403)
  expect((me.body as { code?: string }).code).toBe('ACCOUNT_SUSPENDED')
  expect(profile.status).toBe(403)
  expect((profile.body as { code?: string }).code).toBe('ACCOUNT_SUSPENDED')

  // What the company sees on the next request from its open page (a reload): sent back to login.
  await companyPage.reload()
  await expect(companyPage).toHaveURL(/\/login/)
  await e.shot(companyPage, 'company portal: existing session rejected on the next request (sent to login)')

  // A new login is refused with the suspension message.
  await loginOnPortal(companyPage, 'company', company.username, company.password)
  await expect(companyPage.getByText(/suspended/i).first()).toBeVisible()
  await e.shot(companyPage, 'company portal: new login refused with the suspension message')
  const blocked = await callApi(request, e, 'new login while suspended', 'POST', '/auth/login', {
    body: { username: company.username, password: company.password, userType: 'company' },
  })
  expect(blocked.status).toBe(403)

  // Reactivation through the admin portal.
  await row.getByRole('button', { name: 'Reactivate' }).click()
  await adminPage.getByRole('button', { name: 'Yes, Reactivate' }).click()
  await expect(row.getByText('Active')).toBeVisible()
  await e.shot(adminPage, 'admin portal: company reactivated')

  const reactivated = companyState(company.username)
  await e.db('company account after reactivation', reactivated)
  expect(reactivated.isActive).toBe(true)

  // The very same JWT works again, and the company can sign in again through the UI.
  const restored = await callApi(request, e, 'same JWT after reactivation: GET /company/profile', 'GET', '/company/profile', { token: token as string })
  expect(restored.status).toBe(200)

  await loginOnPortal(companyPage, 'company', company.username, company.password)
  await expect(companyPage).not.toHaveURL(/\/login/)
  await e.shot(companyPage, 'company portal: logged in again after reactivation')

  await companyContext.close()
  await adminContext.close()
})
