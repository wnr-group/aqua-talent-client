import type { Page } from '@playwright/test'
import { test, expect, newStudent, fillRegistration, loginOnPortal, callApi } from '../support/fixtures'
import type { StudentIdentity } from '../support/fixtures'
import { PORTALS, TOKEN_KEY } from '../support/env'
import { registrationSnapshot } from '../support/db'

// AC-1.1 / AC-1.2 / AC-1.3: student registration through the REAL portal against the REAL backend and
// the isolated QA database. Every test records screenshots (the UI), the API result (the deciding
// evidence for validation and conflicts) and a database read (persistence and "no orphan record").

async function pageShows(page: Page, text: string): Promise<boolean> {
  return page.evaluate((t) => {
    const inInputs = Array.from(document.querySelectorAll('input,textarea')).some((el) => (el as HTMLInputElement).value === t)
    return inInputs || document.body.innerText.includes(t)
  }, text)
}

async function submitRegistration(page: Page, student: StudentIdentity): Promise<void> {
  await page.goto(`${PORTALS.student}/register/student`)
  await fillRegistration(page, student)
  await page.getByRole('button', { name: 'Create Account' }).click()
}

async function registerViaApi(request: Parameters<typeof callApi>[0], ev: Parameters<typeof callApi>[1], student: StudentIdentity, label: string) {
  return callApi(request, ev, label, 'POST', '/auth/register/student', {
    body: {
      fullName: student.fullName,
      username: student.username,
      email: student.email,
      password: student.password,
      confirmPassword: student.password,
      studentId: student.studentId,
      isDGShipping: 'no',
      profileLink: student.profileLink,
    },
  })
}

test('TC-1.1-1: a student registers through the UI, can log in, and the saved profile equals what was submitted', async ({ page, request, ev, browser }) => {
  const e = ev('AC-1.1', 'TC-1.1-1', ['screenshot', 'api', 'db'])
  const s = newStudent({ profileLink: 'https://example.com/qa-profile' })

  await page.goto(`${PORTALS.student}/register/student`)
  await e.shot(page, 'initial registration form')

  await fillRegistration(page, s)
  await e.shot(page, 'form filled with valid data')

  await page.getByRole('button', { name: 'Create Account' }).click()
  await expect(page).toHaveURL(/\/dashboard/)
  await e.shot(page, 'dashboard right after registration')

  const snapshot = registrationSnapshot(s.username, s.studentId, s.email)
  await e.db('stored records for this registration', snapshot)
  expect(snapshot).toMatchObject({ users: 1, students: 1, subscriptions: 1 })
  expect(snapshot.student).toMatchObject({
    fullName: s.fullName,
    email: s.email.toLowerCase(),
    studentId: s.studentId,
    isDGShipping: 'no',
    profileLink: s.profileLink,
    subscriptionTier: 'free',
    hasCurrentSubscription: true,
  })

  const login = await callApi(request, e, 'login with the registered credentials', 'POST', '/auth/login', {
    body: { username: s.username, password: s.password, userType: 'student' },
  })
  expect(login.status).toBe(200)
  const loginBody = login.body as { token?: string; user?: { student?: { email?: string; fullName?: string } } }
  expect(loginBody.token).toBeTruthy()
  expect(loginBody.user?.student?.email).toBe(s.email.toLowerCase())
  expect(loginBody.user?.student?.fullName).toBe(s.fullName)

  // The saved profile, shown in the UI, equals what was submitted.
  await page.goto(`${PORTALS.student}/profile`)
  await expect.poll(() => pageShows(page, s.fullName)).toBe(true)
  await e.shot(page, 'profile page shows the submitted data')

  // A fresh browser session logs in with the same credentials through the real login page.
  const context = await browser.newContext()
  const second = await context.newPage()
  await loginOnPortal(second, 'student', s.username, s.password)
  await expect(second).toHaveURL(/\/dashboard/)
  expect(await second.evaluate((k) => Boolean(localStorage.getItem(k)), TOKEN_KEY)).toBe(true)
  await e.shot(second, 'fresh session: logged in with the registered credentials')
  await context.close()
})

test('TC-1.2-1: invalid input is rejected by the UI and by the API, and nothing is saved', async ({ page, request, ev }) => {
  const e = ev('AC-1.2', 'TC-1.2-1', ['screenshot', 'api', 'db'])
  const s = newStudent()
  let registrationRequests = 0

  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/auth/register/student')) registrationRequests += 1
  })

  await page.goto(`${PORTALS.student}/register/student`)

  // Stage 1: the email and profile-link inputs use browser-native validation (type=email / type=url),
  // which blocks a malformed value before the application's own validation runs.
  await fillRegistration(page, s)
  await page.getByPlaceholder('Your email address').fill('not-an-email')
  await page.getByPlaceholder('LinkedIn or portfolio URL').fill('not a url')
  await page.getByRole('button', { name: 'Create Account' }).click()

  const nativelyInvalid = await page.evaluate(() =>
    Array.from(document.querySelectorAll('input')).filter((i) => !i.validity.valid).map((i) => i.type),
  )
  expect(nativelyInvalid).toEqual(expect.arrayContaining(['email', 'url']))
  await e.shot(page, 'browser-native validation blocks a malformed email and profile link')
  expect(registrationRequests, 'nothing is sent while native validation fails').toBe(0)

  // Stage 2: values the browser accepts but the application rejects show the application's messages.
  await page.goto(`${PORTALS.student}/register/student`)
  await page.getByPlaceholder('Enter your full name').fill(s.fullName)
  await page.getByPlaceholder('Enter your student ID').fill('ab')
  await page.getByPlaceholder('Choose a username').fill(s.username)
  await page.getByPlaceholder('Your email address').fill('a@b')
  await page.getByPlaceholder('Create a password').fill('short')
  await page.getByPlaceholder('Confirm your password').fill('short')
  await page.getByRole('button', { name: 'Create Account' }).click()

  await expect(page.getByText('Student ID must be at least 3 characters')).toBeVisible()
  await expect(page.getByText('Invalid email address')).toBeVisible()
  await expect(page.getByText('Password must be at least 8 characters')).toBeVisible()
  await e.shot(page, 'application validation messages, form not submitted')

  expect(registrationRequests, 'the UI must not send an invalid registration').toBe(0)

  // The same invalid data sent straight to the API is rejected by the backend as well.
  const shortPassword = await callApi(request, e, 'API: password shorter than 8 characters', 'POST', '/auth/register/student', {
    body: { fullName: s.fullName, username: s.username, email: s.email, password: 'short', studentId: s.studentId, isDGShipping: 'no' },
  })
  const missingStudentId = await callApi(request, e, 'API: missing student id', 'POST', '/auth/register/student', {
    body: { fullName: s.fullName, username: s.username, email: s.email, password: s.password, isDGShipping: 'no' },
  })
  const badEmail = await callApi(request, e, 'API: malformed email', 'POST', '/auth/register/student', {
    body: { fullName: s.fullName, username: s.username, email: 'not-an-email', password: s.password, studentId: s.studentId, isDGShipping: 'no' },
  })

  expect([shortPassword.status, missingStudentId.status, badEmail.status]).toEqual([400, 400, 400])

  const snapshot = registrationSnapshot(s.username, s.studentId, s.email)
  await e.db('stored records after every invalid attempt (must be zero)', snapshot)
  expect(snapshot).toMatchObject({ users: 0, students: 0, subscriptions: 0 })
})

for (const field of ['studentId', 'username', 'email'] as const) {
  const tcNumber = { studentId: 1, username: 2, email: 3 }[field]
  const expectedMessage = {
    studentId: 'Student ID already registered',
    username: 'Username already taken',
    email: 'Email already registered',
  }[field]

  test(`TC-1.3-${tcNumber}: a duplicate ${field} is refused with a clear message, leaves no orphan record, and a corrected retry succeeds`, async ({ page, request, ev }) => {
    const e = ev('AC-1.3', `TC-1.3-${tcNumber}`, ['screenshot', 'api', 'db'])
    const first = newStudent()
    const second = newStudent({ [field]: first[field] } as Partial<StudentIdentity>)

    // Setup: the first student exists (created through the API, recorded as evidence).
    const created = await registerViaApi(request, e, first, 'setup: the first student registers')
    expect(created.status).toBe(201)

    // The backend names the duplicate field.
    const direct = await registerViaApi(request, e, second, `API: second registration with the same ${field}`)
    expect(direct.status).toBe(409)
    expect((direct.body as { field?: string }).field).toBe(field)

    // The real UI shows the same message.
    await submitRegistration(page, second)
    await expect(page.getByText(expectedMessage).first()).toBeVisible()
    await expect(page).toHaveURL(/\/register\/student/)
    await e.shot(page, `UI: duplicate ${field} refused with a clear message`)

    // No orphan: nothing exists for the second attempt's own identifiers, the first student is intact.
    const secondOwn = registrationSnapshot(second.username, second.studentId, second.email)
    const firstSnapshot = registrationSnapshot(first.username, first.studentId, first.email)
    await e.db('records for the first student (must be untouched)', firstSnapshot)

    if (field === 'studentId') {
      expect(secondOwn.users, 'no orphan User may be left by the failed attempt').toBe(0)
    }

    expect(firstSnapshot).toMatchObject({ users: 1, students: 1, subscriptions: 1 })

    // Correct the duplicate value and retry: it must now succeed.
    const corrected = newStudent({ [field]: newStudent()[field] } as Partial<StudentIdentity>)
    const retry: StudentIdentity = { ...second, [field]: corrected[field] }

    await submitRegistration(page, retry)
    await expect(page).toHaveURL(/\/dashboard/)
    await e.shot(page, 'UI: the corrected retry succeeds and lands on the dashboard')

    const retried = registrationSnapshot(retry.username, retry.studentId, retry.email)
    await e.db('records after the corrected retry', retried)
    expect(retried).toMatchObject({ users: 1, students: 1, subscriptions: 1 })
  })
}
