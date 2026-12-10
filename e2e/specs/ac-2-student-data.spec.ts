import { test, expect, loginOnPortal, callApi } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { dbFind, setResume } from '../support/db'
import { adminToken, makeStudent, makeApprovedCompany, studentDocId } from '../support/world'

// AC-2.1a (student profile persistence), AC-2.1b (media authorization deny paths only: upload and
// download need a real S3 bucket, so those parts are BLOCKED and are NOT tested here), AC-2.2 (the
// admin portal shows the same student data). UI, API and database are compared together.

interface StudentDoc {
  fullName: string
  email: string
  studentId: string
  isDGShipping: string
  profileLink: string | null
  bio: string | null
  location: string | null
}

function storedStudent(username: string): StudentDoc {
  const id = studentDocId(username)
  return dbFind<StudentDoc>('students', { _id: { $oid: id } }).docs[0] as StudentDoc
}

test('TC-2.1-1: a profile edit made in the student portal persists after reload and after logout/login, and equals the API and the database', async ({ browser, request, ev }) => {
  const e = ev('AC-2.1a', 'TC-2.1-1', ['screenshot', 'api', 'db'])
  const s = await makeStudent(request, e)
  const edit = {
    fullName: `${s.identity.fullName} Edited`,
    location: 'Chennai, India',
    bio: 'QA bio: seafarer with five years of deck experience.',
    profileLink: 'https://example.com/qa-edited-profile',
  }

  const context = await browser.newContext()
  const page = await context.newPage()
  await loginOnPortal(page, 'student', s.identity.username, s.identity.password)
  await expect(page).toHaveURL(/\/dashboard/)
  await page.goto(`${PORTALS.student}/profile`)
  await expect(page.locator('label:has-text("Full Name") + input')).toHaveValue(s.identity.fullName)
  await e.shot(page, 'profile before editing (registration data)')

  await page.locator('label:has-text("Full Name") + input').fill(edit.fullName)
  await page.getByPlaceholder('San Francisco, CA').fill(edit.location)
  await page.getByPlaceholder(/Tell us about your mission/).fill(edit.bio)
  await page.getByPlaceholder('https://linkedin.com/in/yourprofile').fill(edit.profileLink)
  await page.getByLabel('Yes').check()
  await e.shot(page, 'profile form edited, not yet saved')

  await page.getByRole('button', { name: 'Save Changes' }).click()
  await expect(page.getByText('Profile updated successfully!').first()).toBeVisible()
  await e.shot(page, 'profile saved')

  const expectDb = (d: StudentDoc) => {
    expect(d.fullName).toBe(edit.fullName)
    expect(d.location).toBe(edit.location)
    expect(d.bio).toBe(edit.bio)
    expect(d.profileLink).toBe(edit.profileLink)
    expect(d.isDGShipping).toBe('yes')
  }

  const stored = storedStudent(s.identity.username)
  await e.db('stored student after the save', stored)
  expectDb(stored)

  // Persistence 1: a page reload shows the saved values.
  await page.reload()
  await expect(page.locator('label:has-text("Full Name") + input')).toHaveValue(edit.fullName)
  await expect(page.getByPlaceholder('San Francisco, CA')).toHaveValue(edit.location)
  await expect(page.getByPlaceholder(/Tell us about your mission/)).toHaveValue(edit.bio)
  await expect(page.getByLabel('Yes')).toBeChecked()
  await e.shot(page, 'after reload: the saved values are shown')

  // Persistence 2: logout and a brand-new login session show the same values.
  const second = await browser.newContext()
  const fresh = await second.newPage()
  await loginOnPortal(fresh, 'student', s.identity.username, s.identity.password)
  await expect(fresh).toHaveURL(/\/dashboard/)
  await fresh.goto(`${PORTALS.student}/profile`)
  await expect(fresh.locator('label:has-text("Full Name") + input')).toHaveValue(edit.fullName)
  await expect(fresh.getByPlaceholder('https://linkedin.com/in/yourprofile')).toHaveValue(edit.profileLink)
  await e.shot(fresh, 'new login session: the saved values are shown')

  // The API returns the same values as the database.
  const api = await callApi(request, e, 'API: GET /student/profile', 'GET', '/student/profile', { token: s.token })
  const body = api.body as StudentDoc
  expect(api.status).toBe(200)
  expect([body.fullName, body.location, body.bio, body.profileLink, body.isDGShipping]).toEqual([edit.fullName, edit.location, edit.bio, edit.profileLink, 'yes'])

  await context.close()
  await second.close()
})

test('TC-2.1-2: invalid profile edits are rejected by the UI and the API, and the stored profile is unchanged', async ({ browser, request, ev }) => {
  const e = ev('AC-2.1a', 'TC-2.1-2', ['screenshot', 'api', 'db'])
  const s = await makeStudent(request, e)
  const other = await makeStudent(request, e)
  const before = storedStudent(s.identity.username)

  // UI: an invalid profile link is refused client-side and nothing is saved.
  const context = await browser.newContext()
  const page = await context.newPage()
  await loginOnPortal(page, 'student', s.identity.username, s.identity.password)
  await expect(page).toHaveURL(/\/dashboard/)
  await page.goto(`${PORTALS.student}/profile`)
  await page.getByPlaceholder('https://linkedin.com/in/yourprofile').fill('not a url')
  await page.getByRole('button', { name: 'Save Changes' }).click()
  await expect(page.getByText('Profile updated successfully!')).toHaveCount(0)
  await e.shot(page, 'UI: invalid profile link is not saved')

  // API: every invalid change is refused with 4xx and a message.
  const patch = (label: string, data: Record<string, unknown>) => callApi(request, e, label, 'PATCH', '/student/profile', { token: s.token, body: data })
  expect((await patch('API: one-character full name', { fullName: 'A' })).status).toBe(400)
  expect((await patch('API: malformed profile link', { profileLink: 'not a url' })).status).toBe(400)
  expect((await patch('API: invalid DG shipping value', { isDGShipping: 'maybe' })).status).toBe(400)
  expect((await patch('API: malformed email', { email: 'nope' })).status).toBe(400)
  expect((await patch('API: email already used by another student', { email: other.identity.email })).status).toBe(409)

  const after = storedStudent(s.identity.username)
  await e.db('stored student before and after the invalid edits (unchanged)', { before, after })
  expect(after).toEqual(before)
  await context.close()
})

test('TC-2.1b-1: protected media keys are refused without authorization (deny paths only; no S3 involved)', async ({ request, ev }) => {
  const e = ev('AC-2.1b', 'TC-2.1b-1', ['api', 'db'])
  const owner = await makeStudent(request, e)
  const stranger = await makeStudent(request, e)
  const company = await makeApprovedCompany(request, e, await adminToken(request))
  const key = `student-resumes/${owner.identity.username}.pdf`

  setResume(owner.identity.username, key)
  await e.db('fixture: the owner has a resume key (no file exists, S3 is not configured)', { key, stored: dbFind('students', { _id: { $oid: studentDocId(owner.identity.username) } }).docs[0]?.['resumeUrl'] })

  const url = `/media/url?key=${encodeURIComponent(key)}`
  const anonymous = await callApi(request, e, 'no token', 'GET', url)
  const otherStudent = await callApi(request, e, "another student's token", 'GET', url, { token: stranger.token })
  const uninvolvedCompany = await callApi(request, e, 'a company with no reviewed application', 'GET', url, { token: company.token })
  expect(anonymous.status).toBe(401)
  expect(otherStudent.status).toBe(403)
  expect(uninvolvedCompany.status).toBe(403)

  // The owner and an admin PASS authorization. What happens next needs S3, so it is recorded, not asserted.
  const ownerResult = await callApi(request, e, 'the owner (passes authorization; presigning needs S3)', 'GET', url, { token: owner.token })
  const adminResult = await callApi(request, e, 'an admin (passes authorization; presigning needs S3)', 'GET', url, { token: await adminToken(request) })
  expect([ownerResult.status, adminResult.status].every((status) => status !== 401 && status !== 403)).toBe(true)
})

test('TC-2.2-1: the admin student list and detail show the same data the student saved', async ({ browser, request, ev }) => {
  const e = ev('AC-2.2', 'TC-2.2-1', ['screenshot', 'api', 'db'])
  const admin = await adminToken(request)
  const s = await makeStudent(request, e)
  const saved = { location: 'Mumbai, India', bio: 'QA bio for the admin view.', profileLink: 'https://example.com/admin-view' }
  expect((await callApi(request, e, 'student saves profile data', 'PATCH', '/student/profile', { token: s.token, body: saved })).status).toBe(200)

  const id = studentDocId(s.identity.username)
  const stored = storedStudent(s.identity.username)
  await e.db('stored student', stored)

  // API: the admin list row and the admin detail equal the database.
  const list = await callApi(request, e, 'admin API: student list filtered to this student', 'GET', `/admin/students?search=${s.identity.username}`, { token: admin })
  const listBody = list.body as { students?: Array<Record<string, unknown>> }
  const row = (listBody.students ?? []).find((r) => r['id'] === id)
  expect(row, 'the student appears in the admin list').toBeTruthy()
  expect([row?.['fullName'], row?.['email'], row?.['studentId']]).toEqual([stored.fullName, stored.email, stored.studentId])

  const detail = await callApi(request, e, 'admin API: student detail', 'GET', `/admin/students/${id}`, { token: admin })
  const d = detail.body as StudentDoc
  expect([d.fullName, d.email, d.studentId, d.isDGShipping, d.profileLink, d.bio, d.location]).toEqual([
    stored.fullName, stored.email, stored.studentId, stored.isDGShipping, stored.profileLink, stored.bio, stored.location,
  ])

  // UI: the real admin portal shows the same values.
  const context = await browser.newContext()
  const page = await context.newPage()
  await loginOnPortal(page, 'admin', (await import('../support/fixtures')).adminCredentials().username, (await import('../support/fixtures')).adminCredentials().password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.admin}/students?search=${s.identity.username}`)
  const uiRow = page.getByRole('row').filter({ hasText: s.identity.fullName })
  await expect(uiRow).toBeVisible()
  await expect(uiRow).toContainText(s.identity.email)
  await e.shot(page, 'admin portal: student list row')

  await uiRow.click()
  await expect(page).toHaveURL(new RegExp(`/students/${id}`))
  await expect(page.getByText(s.identity.studentId.toUpperCase()).first()).toBeVisible()
  await expect(page.getByText(saved.location).first()).toBeVisible()
  await expect(page.getByText(saved.bio).first()).toBeVisible()
  await expect(page.getByText(s.identity.email).first()).toBeVisible()
  await e.shot(page, 'admin portal: student detail shows the saved profile')

  // Negative: a student token cannot read the admin views.
  expect((await callApi(request, e, 'student token on the admin student list', 'GET', '/admin/students', { token: s.token })).status).toBe(403)
  expect((await callApi(request, e, 'student token on the admin student detail', 'GET', `/admin/students/${id}`, { token: s.token })).status).toBe(403)
  const none = await callApi(request, e, 'admin API: search with no match', 'GET', '/admin/students?search=qae2e_no_such_student_zzz', { token: admin })
  expect(((none.body as { students?: unknown[] }).students ?? []).length).toBe(0)
  await context.close()
})
