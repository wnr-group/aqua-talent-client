import crypto from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { callApi, loginToken, newCompany, newStudent, adminCredentials, createApprovedCompany } from './fixtures'
import type { CompanyIdentity, StudentIdentity } from './fixtures'
import type { Evidence } from './evidence'
import { companyState, dbFind } from './db'

// Fixture builders for batch 3. Everything is created through the REAL role-specific APIs with
// genuine tokens (a student registers and applies, a company creates jobs, an admin approves or
// reviews). Every API call is recorded as redacted evidence by callApi.

export interface Actor<T> {
  identity: T
  token: string
}

export async function adminToken(request: APIRequestContext): Promise<string> {
  const admin = adminCredentials()
  return loginToken(request, null, '', admin.username, admin.password, 'admin')
}

export async function makeStudent(request: APIRequestContext, e: Evidence, overrides: Partial<StudentIdentity> = {}): Promise<Actor<StudentIdentity>> {
  const identity = newStudent(overrides)
  const registered = await callApi(request, e, `setup: register student ${identity.username}`, 'POST', '/auth/register/student', {
    body: {
      fullName: identity.fullName,
      username: identity.username,
      email: identity.email,
      password: identity.password,
      confirmPassword: identity.password,
      studentId: identity.studentId,
      isDGShipping: 'no',
      ...(identity.profileLink ? { profileLink: identity.profileLink } : {}),
    },
  })

  if (registered.status !== 201) {
    throw new Error(`student fixture failed: ${registered.status}`)
  }

  const token = await loginToken(request, null, '', identity.username, identity.password, 'student')
  return { identity, token }
}

export async function makeApprovedCompany(request: APIRequestContext, e: Evidence, admin: string): Promise<Actor<CompanyIdentity> & { companyId: string }> {
  const identity = newCompany()
  await createApprovedCompany(request, e, identity, admin, (u) => companyState(u).companyId)
  const token = await loginToken(request, null, '', identity.username, identity.password, 'company')
  return { identity, token, companyId: companyState(identity.username).companyId as string }
}

export function jobPayload(label: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const tag = crypto.randomBytes(3).toString('hex')

  return {
    title: `QAE2E ${label} ${tag}`,
    description: `QA job description for ${label} ${tag}. It is long enough to satisfy the fifty character minimum.`,
    requirements: `QA requirements ${tag}`,
    location: 'Remote QA',
    jobType: 'Full-time',
    salaryRange: '$1,000 - $2,000',
    deadline: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
    ...overrides,
  }
}

export interface JobRef {
  id: string
  title: string
  payload: Record<string, unknown>
}

// A company creates a job through the real API (it starts as "pending" for admin review).
export async function createJob(request: APIRequestContext, e: Evidence, company: string, label: string, overrides: Record<string, unknown> = {}): Promise<JobRef> {
  const payload = jobPayload(label, overrides)
  const created = await callApi(request, e, `setup: company creates job (${label})`, 'POST', '/company/jobs', { token: company, body: payload })

  if (created.status !== 201) {
    throw new Error(`job fixture failed: ${created.status} ${JSON.stringify(created.body)}`)
  }

  const body = created.body as { _id?: string; id?: string }
  return { id: String(body._id ?? body.id), title: String(payload.title), payload }
}

export async function approveJob(request: APIRequestContext, e: Evidence, admin: string, jobId: string): Promise<void> {
  const res = await callApi(request, e, 'setup: admin approves the job', 'PATCH', `/admin/jobs/${jobId}`, { token: admin, body: { status: 'approved' } })

  if (res.status !== 200) {
    throw new Error(`job approval fixture failed: ${res.status}`)
  }
}

export async function apply(request: APIRequestContext, e: Evidence, student: string, jobId: string, label = 'student applies'): Promise<number> {
  return (await callApi(request, e, `setup: ${label}`, 'POST', `/student/jobs/${jobId}/apply`, { token: student })).status
}

export function studentDocId(username: string): string {
  const user = dbFind<{ _id: string }>('users', { username }).docs[0]
  const student = dbFind<{ _id: string }>('students', { userId: { $oid: user?._id } }).docs[0]
  return student?._id as string
}

export function applicationId(studentUsername: string, jobId: string): string {
  const app = dbFind<{ _id: string }>('applications', { studentId: { $oid: studentDocId(studentUsername) }, jobPostingId: { $oid: jobId } }).docs[0]

  if (!app) {
    throw new Error('application not found in the database')
  }

  return app._id
}

export async function adminReview(request: APIRequestContext, e: Evidence, admin: string, appId: string, status: 'reviewed' | 'rejected', reason?: string, label = 'admin reviews the application') {
  return callApi(request, e, `setup: ${label}`, 'PATCH', `/admin/applications/${appId}`, {
    token: admin,
    body: { status, ...(reason ? { rejectionReason: reason } : {}) },
  })
}
