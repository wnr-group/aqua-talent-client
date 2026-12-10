import { test, expect, newCompany, loginOnPortal, callApi, adminCredentials } from '../support/fixtures'
import { PORTALS, TOKEN_KEY } from '../support/env'
import { companyState, dbFind } from '../support/db'
import { adminToken } from '../support/world'

// AC-1.4: a company registers (status pending), cannot log in until an admin approves it, and can log
// in afterwards. Negative cases: a rejected company is refused with the stored reason, a free-email
// domain and a duplicate username/email are rejected. UI, API and database are checked together.
// (Orphan-record behaviour of company registration is risk R1, out of the approved G1 scope.)

test('TC-1.4-1: a company registers, is refused while pending, is approved by the admin in the portal, then logs in', async ({ browser, request, ev }) => {
  const e = ev('AC-1.4', 'TC-1.4-1', ['screenshot', 'api', 'db'])
  const company = newCompany()
  const admin = adminCredentials()

  // 1. Registration through the real company registration page.
  const regContext = await browser.newContext()
  const reg = await regContext.newPage()
  await reg.goto(`${PORTALS.student}/register/company`)
  await e.shot(reg, 'registration form')
  await reg.getByPlaceholder('Enter company name').fill(company.companyName)
  await reg.getByPlaceholder('Choose a username').fill(company.username)
  await reg.getByPlaceholder('Company email address').fill(company.email)
  await reg.getByPlaceholder('example.com').fill(company.companyDomain)
  await reg.getByPlaceholder('Create a password').fill(company.password)
  await reg.getByPlaceholder('Confirm your password').fill(company.password)
  await reg.getByRole('button', { name: 'Register Company' }).click()
  await expect(reg.getByText(/approval|submitted|pending/i).first()).toBeVisible()
  await e.shot(reg, 'registration submitted: waiting for approval message')

  const pending = companyState(company.username)
  await e.db('stored company right after registration (must be pending)', pending)
  expect(pending).toMatchObject({ exists: true, companyStatus: 'pending', isActive: true })

  // 2. Login is refused while pending: UI message and backend 403 with no token.
  const loginContext = await browser.newContext()
  const loginPage = await loginContext.newPage()
  await loginOnPortal(loginPage, 'company', company.username, company.password)
  await expect(loginPage.getByText(/pending approval/i).first()).toBeVisible()
  expect(await loginPage.evaluate((k) => localStorage.getItem(k), TOKEN_KEY)).toBeNull()
  await e.shot(loginPage, 'company portal: login refused while pending')

  const blocked = await callApi(request, e, 'API: login while pending', 'POST', '/auth/login', {
    body: { username: company.username, password: company.password, userType: 'company' },
  })
  expect(blocked.status).toBe(403)
  expect((blocked.body as { token?: string }).token).toBeUndefined()

  // 3. The admin approves it through the admin portal.
  const adminContext = await browser.newContext()
  const adminPage = await adminContext.newPage()
  await loginOnPortal(adminPage, 'admin', admin.username, admin.password)
  await expect(adminPage).not.toHaveURL(/\/login/)
  await adminPage.goto(`${PORTALS.admin}/companies`)
  await adminPage.getByPlaceholder('Search by name, email...').fill(company.companyName)
  const row = adminPage.getByRole('row').filter({ hasText: company.companyName })
  await expect(row).toBeVisible()
  await expect(row.getByText(/pending/i).first()).toBeVisible()
  await e.shot(adminPage, 'admin portal: the new company is listed as pending')
  await row.getByRole('button', { name: 'Approve' }).click()
  await expect(row.getByText(/approved/i).first()).toBeVisible()
  await e.shot(adminPage, 'admin portal: company approved')

  const approved = companyState(company.username)
  await e.db('stored company after approval', approved)
  expect(approved.companyStatus).toBe('approved')

  // 4. The company can now log in: UI and backend.
  await loginOnPortal(loginPage, 'company', company.username, company.password)
  await expect(loginPage).not.toHaveURL(/\/login/)
  expect(await loginPage.evaluate((k) => Boolean(localStorage.getItem(k)), TOKEN_KEY)).toBe(true)
  await e.shot(loginPage, 'company portal: logged in after approval')

  const ok = await callApi(request, e, 'API: login after approval', 'POST', '/auth/login', {
    body: { username: company.username, password: company.password, userType: 'company' },
  })
  expect(ok.status).toBe(200)
  expect((ok.body as { user?: { company?: { status?: string } } }).user?.company?.status).toBe('approved')

  await regContext.close()
  await loginContext.close()
  await adminContext.close()
})

test('TC-1.4-2: rejected company is refused with the reason; free-email and duplicate registrations are rejected', async ({ browser, request, ev }) => {
  const e = ev('AC-1.4', 'TC-1.4-2', ['screenshot', 'api', 'db'])
  const company = newCompany()
  const admin = await adminToken(request)
  const body = {
    companyName: company.companyName,
    username: company.username,
    email: company.email,
    companyDomain: company.companyDomain,
    password: company.password,
    confirmPassword: company.password,
  }

  // Free-email domains are refused by the backend and nothing is stored.
  const freeMail = await callApi(request, e, 'API: free-email domain (gmail.com)', 'POST', '/auth/register/company', {
    body: { ...body, email: `${company.username}@gmail.com`, companyDomain: 'gmail.com' },
  })
  expect(freeMail.status).toBe(400)
  expect(dbFind('users', { username: company.username }).count).toBe(0)

  // Short password is refused too.
  const shortPw = await callApi(request, e, 'API: password shorter than 8', 'POST', '/auth/register/company', { body: { ...body, password: 'short', confirmPassword: 'short' } })
  expect(shortPw.status).toBe(400)

  // A valid registration, then duplicates.
  expect((await callApi(request, e, 'API: valid registration', 'POST', '/auth/register/company', { body })).status).toBe(201)
  const dupUser = await callApi(request, e, 'API: duplicate username', 'POST', '/auth/register/company', {
    body: { ...body, email: `other_${company.email}` },
  })
  expect(dupUser.status).toBe(409)
  const other = newCompany()
  const dupEmail = await callApi(request, e, 'API: duplicate email', 'POST', '/auth/register/company', {
    body: { ...body, username: other.username, companyName: other.companyName },
  })
  expect(dupEmail.status).toBe(409)
  await e.db('stored records for the one valid registration (exactly one user, one company)', {
    users: dbFind('users', { username: company.username }).count,
    company: companyState(company.username),
  })
  expect(dbFind('users', { username: other.username }).count).toBe(0)

  // The admin rejects it with a reason; the reason is required.
  const companyId = companyState(company.username).companyId as string
  const noReason = await callApi(request, e, 'API: reject without a reason', 'PATCH', `/admin/companies/${companyId}`, { token: admin, body: { status: 'rejected' } })
  expect(noReason.status).toBe(400)
  const rejected = await callApi(request, e, 'API: reject with a reason', 'PATCH', `/admin/companies/${companyId}`, {
    token: admin,
    body: { status: 'rejected', rejectionReason: 'Domain could not be verified' },
  })
  expect(rejected.status).toBe(200)
  await e.db('stored company after rejection', companyState(company.username))
  expect(companyState(company.username).companyStatus).toBe('rejected')

  // The rejected company is refused at login, in the API and in the real company portal, with the reason.
  const refused = await callApi(request, e, 'API: rejected company logs in', 'POST', '/auth/login', { body: { username: company.username, password: company.password, userType: 'company' } })
  expect(refused.status).toBe(403)
  expect(JSON.stringify(refused.body)).toContain('Domain could not be verified')

  const context = await browser.newContext()
  const page = await context.newPage()
  await loginOnPortal(page, 'company', company.username, company.password)
  await expect(page.getByText(/Domain could not be verified/).first()).toBeVisible()
  expect(await page.evaluate((k) => localStorage.getItem(k), TOKEN_KEY)).toBeNull()
  await e.shot(page, 'company portal: rejected company refused with the stored reason')
  await context.close()
})
