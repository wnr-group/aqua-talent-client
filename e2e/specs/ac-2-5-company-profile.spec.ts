import { test, expect, loginOnPortal, callApi, adminCredentials, newCompany } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { dbFind, companyState } from '../support/db'
import { adminToken, makeApprovedCompany, createJob, approveJob } from '../support/world'

// AC-2.5a: a company edits its profile in the real company portal; the admin company view and the public
// company information show the new values. The public view only exists for APPROVED companies.
// AC-2.5b (logo upload and its public retrieval) is BLOCKED: it needs a test S3 bucket and is not tested.

interface CompanyDoc {
  name: string
  email: string
  description: string | null
  website: string | null
  foundedYear: number | null
  socialLinks?: { linkedin?: string | null; twitter?: string | null }
}

test('TC-2.5-1: a profile edit in the company portal is stored and shown to the admin and the public', async ({ browser, request, ev }) => {
  const e = ev('AC-2.5a', 'TC-2.5-1', ['screenshot', 'api', 'db'])
  test.setTimeout(180_000)
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const adminLogin = adminCredentials()
  const edit = {
    description: `QA company description ${company.identity.username}: marine crewing and training.`,
    website: 'https://example.com/qa-company',
    foundedYear: '2008',
    linkedin: 'https://linkedin.com/company/qa-company',
    twitter: 'https://twitter.com/qa-company',
  }

  // The company edits its profile in the real portal.
  const companyContext = await browser.newContext()
  const page = await companyContext.newPage()
  await loginOnPortal(page, 'company', company.identity.username, company.identity.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.company}/profile`)
  // The company name is read-only for the company (a disabled field).
  await expect(page.locator('input[disabled]').first()).toHaveValue(company.identity.companyName)
  await page.getByPlaceholder(/Share your mission/).fill(edit.description)
  await page.getByPlaceholder('https://example.com').fill(edit.website)
  await page.getByPlaceholder('2008').fill(edit.foundedYear)
  await page.getByPlaceholder('https://linkedin.com/company/your-company').fill(edit.linkedin)
  await page.getByPlaceholder('https://twitter.com/your-company').fill(edit.twitter)
  await e.shot(page, 'company portal: profile edited, not yet saved')
  await page.getByRole('button', { name: 'Save Changes' }).click()
  await expect(page.getByText(/updated|saved/i).first()).toBeVisible()
  await e.shot(page, 'company portal: profile saved')

  const stored = dbFind<CompanyDoc>('companies', { _id: { $oid: company.companyId } }).docs[0] as CompanyDoc
  await e.db('stored company after the save', stored)
  expect(stored).toMatchObject({ description: edit.description, website: edit.website, foundedYear: Number(edit.foundedYear) })
  expect(stored.socialLinks).toMatchObject({ linkedin: edit.linkedin, twitter: edit.twitter })

  // Persistence: a reload shows the saved values.
  await page.reload()
  await expect(page.getByPlaceholder(/Share your mission/)).toHaveValue(edit.description)
  await expect(page.getByPlaceholder('https://example.com')).toHaveValue(edit.website)
  await e.shot(page, 'company portal: after reload the saved values are shown')

  // The admin sees the new values: API, then the real admin portal.
  const adminProfile = await callApi(request, e, 'admin API: company profile', 'GET', `/admin/companies/${company.companyId}/profile`, { token: admin })
  expect(adminProfile.status).toBe(200)
  expect(adminProfile.body).toMatchObject({ description: edit.description, website: edit.website, foundedYear: Number(edit.foundedYear) })

  const adminContext = await browser.newContext()
  const adminPage = await adminContext.newPage()
  await loginOnPortal(adminPage, 'admin', adminLogin.username, adminLogin.password)
  await expect(adminPage).not.toHaveURL(/\/login/)
  await adminPage.goto(`${PORTALS.admin}/companies`)
  await adminPage.getByPlaceholder('Search by name, email...').fill(company.identity.companyName)
  const row = adminPage.getByRole('row').filter({ hasText: company.identity.companyName })
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'View' }).click()
  await expect(adminPage.getByText(edit.description).first()).toBeVisible()
  await e.shot(adminPage, 'admin portal: the company profile shows the new values')

  // The public information of an APPROVED company: anonymous API and the public job page.
  const publicApi = await callApi(request, e, 'anonymous API: public company profile (approved)', 'GET', `/companies/${company.companyId}/public`)
  expect(publicApi.status).toBe(200)
  expect(JSON.stringify(publicApi.body)).toContain(edit.description)

  const job = await createJob(request, e, company.token, 'public-company')
  await approveJob(request, e, admin, job.id)
  const publicContext = await browser.newContext()
  const publicPage = await publicContext.newPage()
  await publicPage.goto(`${PORTALS.student}/jobs/${job.id}`)
  await expect(publicPage.getByText(edit.description).first()).toBeVisible()
  await e.shot(publicPage, 'public job page (no login): the company section shows the new description')

  await companyContext.close()
  await adminContext.close()
  await publicContext.close()
})

test('TC-2.5-2: invalid profile data is refused and stored values stay unchanged; a pending company has no public profile', async ({ request, ev }) => {
  const e = ev('AC-2.5a', 'TC-2.5-2', ['api', 'db'])
  const admin = await adminToken(request)
  const company = await makeApprovedCompany(request, e, admin)
  const before = dbFind<CompanyDoc>('companies', { _id: { $oid: company.companyId } }).docs[0] as CompanyDoc

  const patch = (label: string, body: Record<string, unknown>) => callApi(request, e, label, 'PATCH', '/company/profile', { token: company.token, body })
  expect((await patch('API: malformed website', { website: 'not a url' })).status).toBe(400)
  expect((await patch('API: malformed LinkedIn link', { linkedin: 'nope' })).status).toBe(400)
  expect((await patch('API: founded year in the far future', { foundedYear: 3000 })).status).toBe(400)
  expect((await patch('API: one-character company name', { name: 'A' })).status).toBe(400)
  expect((await patch('API: malformed email', { email: 'nope' })).status).toBe(400)

  const after = dbFind<CompanyDoc>('companies', { _id: { $oid: company.companyId } }).docs[0] as CompanyDoc
  await e.db('stored company before and after the invalid edits (unchanged)', { before, after })
  expect(after).toEqual(before)

  // A pending (not yet approved) company has no public profile.
  const pending = newCompany()
  expect(
    (
      await callApi(request, e, 'setup: register a company that stays pending', 'POST', '/auth/register/company', {
        body: { ...pending, confirmPassword: pending.password },
      })
    ).status,
  ).toBe(201)
  const pendingId = companyState(pending.username).companyId as string
  await e.db('the second company is pending', companyState(pending.username))
  expect((await callApi(request, e, 'anonymous API: public profile of a PENDING company', 'GET', `/companies/${pendingId}/public`)).status).toBe(404)
  expect((await callApi(request, e, 'anonymous API: public profile of the approved company (control)', 'GET', `/companies/${company.companyId}/public`)).status).toBe(200)
  expect((await callApi(request, e, 'anonymous API: malformed company id', 'GET', '/companies/not-an-id/public')).status).toBe(400)
})
