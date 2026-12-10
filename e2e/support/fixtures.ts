import crypto from 'node:crypto'
import fs from 'node:fs'
import { test as base, expect } from '@playwright/test'
import type { APIRequestContext, Page } from '@playwright/test'
import { API, CREDENTIALS_FILE, E2E_PREFIX, PORTALS } from './env'
import { Evidence } from './evidence'

export type Need = 'screenshot' | 'api' | 'db'

export interface StudentIdentity {
  fullName: string
  username: string
  email: string
  password: string
  studentId: string
  profileLink: string
}

// Unique, synthetic identities. Passwords are random per call and never written anywhere.
export function newStudent(overrides: Partial<StudentIdentity> = {}): StudentIdentity {
  const token = `${E2E_PREFIX}${crypto.randomBytes(3).toString('hex')}`

  return {
    fullName: `QA Student ${token}`,
    username: token,
    email: `${token}@at2-qa.invalid`,
    password: crypto.randomBytes(9).toString('hex'),
    studentId: token.toUpperCase(),
    profileLink: '',
    ...overrides,
  }
}

export interface CompanyIdentity {
  companyName: string
  username: string
  email: string
  companyDomain: string
  password: string
}

export function newCompany(): CompanyIdentity {
  const token = `${E2E_PREFIX}${crypto.randomBytes(3).toString('hex')}`

  return {
    companyName: `QAE2E Company ${token}`,
    username: token,
    email: `${token}@at2-qa-company.invalid`,
    companyDomain: 'at2-qa-company.invalid',
    password: crypto.randomBytes(9).toString('hex'),
  }
}

export function adminCredentials(): { username: string; password: string } {
  return JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8')) as { username: string; password: string }
}

export interface ApiResult {
  status: number
  body: unknown
}

// Direct API call that is also recorded as evidence (status code and body are the deciding
// evidence for authorization and persistence checks). Tokens are redacted before anything is written.
export async function callApi(
  request: APIRequestContext,
  evidence: Evidence,
  label: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  options: { token?: string; body?: unknown } = {},
): Promise<ApiResult> {
  const send = () =>
    request.fetch(`${API}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      data: options.body === undefined ? undefined : JSON.stringify(options.body),
    })

  // A socket the server has already closed (idle keep-alive) surfaces as ECONNRESET before any HTTP
  // exchange happens. Such a request never reached the application, so it is retried (at most twice) and
  // the retry count is recorded in the evidence. Playwright's own error text would print the request
  // headers, including the bearer token, so every failure is rethrown with tokens removed.
  let retries = 0
  let response: Awaited<ReturnType<typeof send>> | undefined

  for (;;) {
    try {
      response = await send()
      break
    } catch (error) {
      const message = String((error as Error).message ?? error)

      if (/ECONNRESET/.test(message) && retries < 2) {
        retries += 1
        continue
      }

      const safe = message
        .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[REDACTED_JWT]')
        .replace(/Bearer\s+\S+/g, 'Bearer [REDACTED]')
        .split('\n')[0]

      throw new Error(`${method} ${path} failed after ${retries} retries: ${safe}`)
    }
  }

  const text = await response.text()
  let body: unknown = text

  try {
    body = JSON.parse(text)
  } catch {
    // keep the raw text
  }

  await evidence.api(label, {
    method,
    url: `${API}${path}`,
    status: response.status(),
    requestBody: options.body,
    responseBody: body,
    ...(retries > 0 ? { retriedAfterConnectionReset: retries } : {}),
  })

  return { status: response.status(), body }
}

// Logs in through the real login API and returns the genuine token (held in memory only).
export async function loginToken(
  request: APIRequestContext,
  evidence: Evidence | null,
  label: string,
  username: string,
  password: string,
  userType: 'student' | 'company' | 'admin',
): Promise<string> {
  const body = { username, password, userType }

  if (evidence) {
    const result = await callApi(request, evidence, label, 'POST', '/auth/login', { body })
    return (result.body as { token: string }).token
  }

  const response = await request.post(`${API}/auth/login`, { data: body })
  return ((await response.json()) as { token: string }).token
}

// Fixture: a company that registered through the real API and was approved by a genuine admin token.
// (The registration-and-approval flow itself is AC-1.4, tested separately through the UI.)
export async function createApprovedCompany(
  request: APIRequestContext,
  evidence: Evidence,
  company: CompanyIdentity,
  adminToken: string,
  companyIdLookup: (username: string) => string | null,
): Promise<void> {
  const registered = await callApi(request, evidence, 'setup: register the company', 'POST', '/auth/register/company', {
    body: {
      companyName: company.companyName,
      username: company.username,
      email: company.email,
      companyDomain: company.companyDomain,
      password: company.password,
      confirmPassword: company.password,
    },
  })

  if (registered.status !== 201) {
    throw new Error(`company fixture registration failed: ${registered.status} ${JSON.stringify(registered.body)}`)
  }

  const companyId = companyIdLookup(company.username)

  if (!companyId) {
    throw new Error('company fixture: the company record was not created')
  }

  const approved = await callApi(request, evidence, 'setup: an admin approves the company', 'PATCH', `/admin/companies/${companyId}`, {
    token: adminToken,
    body: { status: 'approved' },
  })

  if (approved.status !== 200) {
    throw new Error(`company fixture approval failed: ${approved.status}`)
  }
}

// ---- UI helpers for the real portals --------------------------------------------------------

export async function fillRegistration(page: Page, student: StudentIdentity): Promise<void> {
  await page.getByPlaceholder('Enter your full name').fill(student.fullName)
  await page.getByPlaceholder('Enter your student ID').fill(student.studentId)
  await page.getByPlaceholder('Choose a username').fill(student.username)
  await page.getByPlaceholder('Your email address').fill(student.email)
  await page.getByPlaceholder('Create a password').fill(student.password)
  await page.getByPlaceholder('Confirm your password').fill(student.password)

  if (student.profileLink) {
    await page.getByPlaceholder('LinkedIn or portfolio URL').fill(student.profileLink)
  }
}

export async function loginOnPortal(page: Page, portal: keyof typeof PORTALS, username: string, password: string): Promise<void> {
  await page.goto(`${PORTALS[portal]}/login`)
  await page.getByPlaceholder('Enter your username').fill(username)
  await page.getByPlaceholder('Enter your password').fill(password)
  // The login page also contains a contact form with its own submit button, so match the sign-in one.
  await page.getByRole('button', { name: /^Sign In as/i }).click()
}

export const test = base.extend<{ ev: (ac: string, tc: string, needs: Need[]) => Evidence }>({
  // Playwright requires the first argument to be a destructuring pattern (it reads it to find dependencies),
  // so the empty pattern is intentional. The second argument is named `provide` so it is not mistaken for a React hook.
  // eslint-disable-next-line no-empty-pattern
  ev: async ({}, provide, testInfo) => {
    await provide((ac, tc, needs) => {
      testInfo.annotations.push(
        { type: 'AC', description: ac },
        { type: 'TC', description: tc },
        { type: 'NEEDS', description: needs.join(',') },
      )
      return new Evidence(testInfo, ac, tc)
    })
  },
})

export { expect }
