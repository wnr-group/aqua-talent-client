import crypto from 'node:crypto'
import type { Page } from '@playwright/test'
import { test, expect, loginOnPortal, callApi, adminCredentials } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { dbFind } from '../support/db'
import { adminToken, makeStudent, makeApprovedCompany, studentDocId } from '../support/world'

// AC-6.5: plans and add-ons managed in the real admin portal show up correctly (name, price, currency) on
// the student side, edits are reflected, and a deactivated plan is no longer offered. UI, API and database are
// compared; non-admin tokens are refused.
//
// Known gap (kept visible): "a deactivated plan cannot be purchased" is verified by the SERVICE test
// tests/ac-6-5-inactive-plan.test.js (backend, simulated gateway), not in the browser, because the QA backend
// has no Razorpay credentials and a real checkout is outside the authorised scope.

interface PlanDoc {
  name: string
  description: string
  priceINR: number
  priceUSD: number
  maxApplications: number | null
  isActive: boolean
}

interface AddonDoc {
  name: string
  type: string
  priceINR: number | null
  priceUSD: number | null
  zoneCount?: number | null
  jobCreditCount?: number | null
}

const planCard = (page: Page, name: string) => page.getByText(name).first().locator('xpath=ancestor::div[.//button[normalize-space()="Edit"]][1]')

test('TC-6.5-1: plan created, edited and deactivated in the admin portal; the student side follows each step', async ({ browser, request, ev }) => {
  const e = ev('AC-6.5', 'TC-6.5-1', ['screenshot', 'api', 'db'])
  test.setTimeout(240_000)
  const admin = await adminToken(request)
  const adminLogin = adminCredentials()
  const tag = crypto.randomBytes(3).toString('hex')
  const name = `QAE2E UI plan ${tag}`
  const student = await makeStudent(request, e)

  const adminContext = await browser.newContext()
  const page = await adminContext.newPage()
  await loginOnPortal(page, 'admin', adminLogin.username, adminLogin.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.admin}/subscription-plans`)

  // Create in the UI.
  await page.getByRole('button', { name: 'Create Plan' }).first().click()
  await page.getByPlaceholder('e.g., Pro Plan').fill(name)
  await page.getByPlaceholder('Describe what this plan offers...').fill('QA plan created through the admin portal')
  await page.getByPlaceholder('Enter price in INR').fill('1499')
  await page.getByPlaceholder('Enter price in USD').fill('19')
  await page.getByPlaceholder('Empty = unlimited').first().fill('10')
  await e.shot(page, 'admin portal: create-plan dialog filled')
  await page.getByRole('button', { name: 'Create Plan' }).last().click()
  await expect(planCard(page, name)).toBeVisible()
  await e.shot(page, 'admin portal: the new plan is listed')

  const created = dbFind<PlanDoc>('availableservices', { name }).docs
  await e.db('stored plan after creation', created)
  expect(created).toHaveLength(1)
  expect(created[0]).toMatchObject({ name, priceINR: 1499, priceUSD: 19, maxApplications: 10, isActive: true })
  const planId = (created[0] as unknown as { _id: string })._id

  // Student side: the public services API and the real subscription page show the plan and its price.
  const offered = await callApi(request, e, 'student-facing API: GET /services after creation', 'GET', '/services', { token: student.token })
  const offeredPlan = ((offered.body as { services?: Array<Record<string, unknown>> }).services ?? (offered.body as Array<Record<string, unknown>>)).find((s) => s['name'] === name)
  expect(offeredPlan, 'the new plan is offered').toBeTruthy()
  expect([offeredPlan?.['priceINR'], offeredPlan?.['priceUSD']]).toEqual([1499, 19])

  const studentContext = await browser.newContext()
  const studentPage = await studentContext.newPage()
  await loginOnPortal(studentPage, 'student', student.identity.username, student.identity.password)
  await expect(studentPage).toHaveURL(/\/dashboard/)
  await studentPage.goto(`${PORTALS.student}/subscription`)
  await expect(studentPage.getByText(name).first()).toBeVisible()
  await expect(studentPage.locator('body')).toContainText(/1,?499/)
  await e.shot(studentPage, 'student portal: the new plan is offered with its INR price')

  // Edit the price in the UI: database and student side follow.
  await planCard(page, name).getByRole('button', { name: 'Edit' }).click()
  await page.getByPlaceholder('Enter price in INR').fill('1799')
  await page.getByRole('button', { name: 'Update Plan' }).click()
  await expect.poll(() => dbFind<PlanDoc>('availableservices', { name }).docs[0]?.priceINR).toBe(1799)
  await e.db('stored plan after the price edit', dbFind<PlanDoc>('availableservices', { name }).docs[0])
  await e.shot(page, 'admin portal: the plan after the price edit')
  await studentPage.reload()
  await expect(studentPage.locator('body')).toContainText(/1,?799/)
  await e.shot(studentPage, 'student portal: the edited price is shown')

  // Deactivate in the UI: no longer offered.
  await planCard(page, name).getByRole('button', { name: 'Deactivate' }).click()
  await e.shot(page, 'admin portal: deactivate confirmation')
  await page.getByRole('button', { name: 'Deactivate', exact: true }).last().click()
  await expect.poll(() => dbFind<PlanDoc>('availableservices', { name }).docs[0]?.isActive).toBe(false)
  await e.db('stored plan after deactivation', dbFind<PlanDoc>('availableservices', { name }).docs[0])

  const after = await callApi(request, e, 'student-facing API: GET /services after deactivation', 'GET', '/services', { token: student.token })
  expect(JSON.stringify(after.body)).not.toContain(name)
  await studentPage.reload()
  await expect(studentPage.getByText(name)).toHaveCount(0)
  await e.shot(studentPage, 'student portal: the deactivated plan is no longer offered')

  // Authorization and validation.
  const company = await makeApprovedCompany(request, e, admin)
  const body = { name: `QAE2E refused ${tag}`, description: 'QA plan that must not be created', priceINR: 100, priceUSD: 2, maxApplications: 1 }
  expect((await callApi(request, e, 'student token tries to create a plan', 'POST', '/admin/subscription-plans', { token: student.token, body })).status).toBe(403)
  expect((await callApi(request, e, 'company token tries to create a plan', 'POST', '/admin/subscription-plans', { token: company.token, body })).status).toBe(403)
  expect((await callApi(request, e, 'admin sends a one-character plan name', 'POST', '/admin/subscription-plans', { token: admin, body: { ...body, name: 'A' } })).status).toBe(400)
  expect((await callApi(request, e, 'admin sends a negative price', 'POST', '/admin/subscription-plans', { token: admin, body: { ...body, priceINR: -5 } })).status).toBe(400)
  expect((await callApi(request, e, 'student token tries to deactivate a plan', 'DELETE', `/admin/subscription-plans/${planId}`, { token: student.token })).status).toBe(403)
  expect(dbFind('availableservices', { name: body.name }).count, 'the refused requests created nothing').toBe(0)

  await adminContext.close()
  await studentContext.close()
})

test('TC-6.5-2: add-ons created and edited in the admin portal appear on the student side with the right prices', async ({ browser, request, ev }) => {
  const e = ev('AC-6.5', 'TC-6.5-2', ['screenshot', 'api', 'db'])
  test.setTimeout(240_000)
  const admin = await adminToken(request)
  const adminLogin = adminCredentials()
  const tag = crypto.randomBytes(3).toString('hex')
  const zoneName = `QAE2E zone addon ${tag}`
  const jobsName = `QAE2E jobs addon ${tag}`
  const student = await makeStudent(request, e)

  // A paid plan so the student sees the add-on panels (add-ons are for paid plans only).
  const plan = await callApi(request, e, 'setup: admin creates a paid plan', 'POST', '/admin/subscription-plans', {
    token: admin,
    body: { name: `QAE2E addon host plan ${tag}`, description: 'QA plan hosting add-on checks', priceINR: 500, priceUSD: 6, maxApplications: 5, tier: 'paid' },
  })
  expect(plan.status).toBe(201)
  const planId = String((plan.body as { id?: string; _id?: string }).id ?? (plan.body as { _id?: string })._id)
  expect((await callApi(request, e, 'setup: admin assigns the paid plan', 'PATCH', `/admin/students/${studentDocId(student.identity.username)}/subscription`, { token: admin, body: { serviceId: planId } })).status).toBe(200)

  // A jobs add-on through the API, a zone add-on through the real UI.
  const jobs = await callApi(request, e, 'setup: admin creates a jobs add-on', 'POST', '/admin/addons', {
    token: admin,
    body: { name: jobsName, type: 'jobs', priceINR: 299, priceUSD: 4, jobCreditCount: 5 },
  })
  expect(jobs.status).toBe(201)

  const adminContext = await browser.newContext()
  const page = await adminContext.newPage()
  await loginOnPortal(page, 'admin', adminLogin.username, adminLogin.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.admin}/addons`)
  await page.getByRole('button', { name: 'Create Addon' }).first().click()
  await page.getByPlaceholder('e.g., 1 Extra Zone').fill(zoneName)
  await page.getByPlaceholder('Describe what this addon provides...').fill('QA zone add-on created in the admin portal')
  // The add-on dialog's number inputs are, in order: India price, international price, zone count.
  const numbers = page.locator('input[type="number"]')
  await numbers.nth(0).fill('799')
  await numbers.nth(1).fill('10')
  await numbers.nth(2).fill('1')
  await e.shot(page, 'admin portal: create-add-on dialog filled')
  await page.getByRole('button', { name: 'Create Addon' }).last().click()
  await expect(page.getByText(zoneName).first()).toBeVisible()
  await e.shot(page, 'admin portal: the zone add-on is listed')

  const zoneDoc = dbFind<AddonDoc>('addons', { name: zoneName }).docs[0] as AddonDoc
  await e.db('stored zone add-on after creation', zoneDoc)
  expect(zoneDoc).toMatchObject({ type: 'zone', priceINR: 799, priceUSD: 10, zoneCount: 1 })

  // Student API: both add-ons are offered with the stored prices.
  const zoneApi = await callApi(request, e, 'student API: zone add-ons', 'GET', '/student/zone-addons', { token: student.token })
  const jobsApi = await callApi(request, e, 'student API: jobs add-ons', 'GET', '/student/jobs-addons', { token: student.token })
  const zoneOffered = ((zoneApi.body as { addons?: Array<Record<string, unknown>> }).addons ?? []).find((a) => a['name'] === zoneName)
  const jobsOffered = ((jobsApi.body as { addons?: Array<Record<string, unknown>> }).addons ?? []).find((a) => a['name'] === jobsName)
  expect([zoneOffered?.['priceINR'], zoneOffered?.['priceUSD']]).toEqual([799, 10])
  expect([jobsOffered?.['priceINR'], jobsOffered?.['priceUSD']]).toEqual([299, 4])

  // Student UI: the jobs add-on panel shows the add-on and its price.
  const studentContext = await browser.newContext()
  const studentPage = await studentContext.newPage()
  await loginOnPortal(studentPage, 'student', student.identity.username, student.identity.password)
  await expect(studentPage).toHaveURL(/\/dashboard/)
  await studentPage.goto(`${PORTALS.student}/subscription`)
  await expect(studentPage.getByText(jobsName).first()).toBeVisible()
  await expect(studentPage.locator('body')).toContainText(/299/)
  await e.shot(studentPage, 'student portal: the jobs add-on and its price are shown')

  // Edit the zone add-on price in the UI: database and student API follow.
  const addonCard = page.getByText(zoneName).first().locator('xpath=ancestor::div[.//button[normalize-space()="Edit"]][1]')
  await addonCard.getByRole('button', { name: 'Edit' }).click()
  await page.locator('input[type="number"]').nth(0).fill('899')
  await page.getByRole('button', { name: 'Update Addon' }).click()
  await expect.poll(() => dbFind<AddonDoc>('addons', { name: zoneName }).docs[0]?.priceINR).toBe(899)
  await e.db('stored zone add-on after the price edit', dbFind<AddonDoc>('addons', { name: zoneName }).docs[0])
  await e.shot(page, 'admin portal: the add-on after the price edit')
  const zoneAfter = await callApi(request, e, 'student API: zone add-ons after the edit', 'GET', '/student/zone-addons', { token: student.token })
  const edited = ((zoneAfter.body as { addons?: Array<Record<string, unknown>> }).addons ?? []).find((a) => a['name'] === zoneName)
  expect(edited?.['priceINR']).toBe(899)

  // Validation and authorization.
  const company = await makeApprovedCompany(request, e, admin)
  expect((await callApi(request, e, 'admin creates a duplicate add-on name', 'POST', '/admin/addons', { token: admin, body: { name: jobsName, type: 'jobs', priceINR: 1, priceUSD: 1, jobCreditCount: 1 } })).status).toBe(409)
  expect((await callApi(request, e, 'admin sends an invalid add-on type', 'POST', '/admin/addons', { token: admin, body: { name: `QAE2E bad ${tag}`, type: 'banana', priceINR: 1, priceUSD: 1 } })).status).toBe(400)
  expect((await callApi(request, e, 'student token tries to create an add-on', 'POST', '/admin/addons', { token: student.token, body: { name: `QAE2E refused ${tag}`, type: 'jobs', priceINR: 1, priceUSD: 1, jobCreditCount: 1 } })).status).toBe(403)
  expect((await callApi(request, e, 'company token tries to edit an add-on', 'PATCH', `/admin/addons/${(zoneDoc as unknown as { _id: string })._id}`, { token: company.token, body: { priceINR: 1 } })).status).toBe(403)
  expect(dbFind<AddonDoc>('addons', { name: zoneName }).docs[0]?.priceINR, 'the refused requests changed nothing').toBe(899)

  await adminContext.close()
  await studentContext.close()
})
