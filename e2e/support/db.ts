import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { SERVICE_DIR } from './env'

// Database evidence comes from the service repo's guarded CLI (tests/support/db-evidence.js), so
// every read and write goes through the isolation guard and no database driver is needed here.

interface CliReply<T> {
  ok: boolean
  result?: T
  error?: string
}

export function dbEvidence<T = unknown>(command: string, args: string[] = [], env: Record<string, string> = {}): T {
  const script = path.join(SERVICE_DIR, 'tests', 'support', 'db-evidence.js')

  const output = execFileSync(process.execPath, [script, command, ...args], {
    cwd: SERVICE_DIR,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 60_000,
  })

  const lastLine = output.trim().split('\n').pop() ?? ''
  const reply = JSON.parse(lastLine) as CliReply<T>

  if (!reply.ok) {
    throw new Error(`db-evidence ${command} failed: ${reply.error ?? 'unknown error'}`)
  }

  return reply.result as T
}

export interface RegistrationSnapshot {
  users: number
  students: number
  subscriptions: number
  user: { userType: string; isActive: boolean } | null
  student: {
    fullName: string
    email: string
    studentId: string
    isDGShipping: string
    profileLink: string | null
    subscriptionTier: string
    hasCurrentSubscription: boolean
  } | null
}

export function registrationSnapshot(username: string, studentId: string, email: string): RegistrationSnapshot {
  return dbEvidence<RegistrationSnapshot>('registration', [username, studentId, email])
}

export function userState(username: string): { exists: boolean; userType?: string; isActive?: boolean } {
  return dbEvidence('user-state', [username])
}

export function userIds(username: string): { exists: boolean; userId?: string; studentDocId?: string | null } {
  return dbEvidence('ids', [username])
}

export interface ZonedJobFixture {
  jobId: string
  zoneId: string
  zoneName: string
  title: string
  description: string
  requirements: string
}

// Direct DB writes for states the UI cannot reach cheaply (an admin-built zone and an approved job).
export function zonedJobFixture(label: string): ZonedJobFixture {
  return dbEvidence<ZonedJobFixture>('zoned-job-fixture', [label])
}

export function restrictPlan(username: string): { restricted: boolean; subscriptionId: string } {
  return dbEvidence('restrict-plan', [username])
}

export function applicationCount(username: string): { applications: number } {
  return dbEvidence('applications', [username])
}

export interface DocList<T = Record<string, unknown>> {
  count: number
  docs: T[]
}

// Read-only query against an allow-listed collection (password hashes are never returned).
export function dbFind<T = Record<string, unknown>>(collection: string, filter: Record<string, unknown> = {}): DocList<T> {
  return dbEvidence<DocList<T>>('find', [collection, JSON.stringify(filter)])
}

export function dbCount(collection: string, filter: Record<string, unknown> = {}): number {
  return dbEvidence<{ count: number }>('count', [collection, JSON.stringify(filter)]).count
}

export function setResume(username: string, key: string): void {
  dbEvidence('set-resume', [username, key])
}

export function companyState(username: string): { exists: boolean; isActive: boolean | null; companyStatus: string | null; companyId: string | null } {
  return dbEvidence('company-state', [username])
}

export function planWithoutFeatures(mode: 'missing' | 'null'): { name: string; hasFeaturesField: boolean; features: unknown } {
  return dbEvidence('plan-without-features', [mode])
}

export function removePlan(name: string): { removed: number } {
  return dbEvidence('remove-plan', [name])
}
