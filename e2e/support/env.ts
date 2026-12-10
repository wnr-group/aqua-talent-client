import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Constants for the AT2-QA-001 browser suite. Nothing here is a secret: per-run credentials are
// generated at start-up into e2e/.run/ (git-ignored) and never printed or committed.

const here = path.dirname(fileURLToPath(import.meta.url))

export const TICKET = 'AT2-QA-001'
export const CLIENT_ROOT = path.resolve(here, '..', '..')
export const SERVICE_DIR = process.env.AT2_SERVICE_DIR ?? path.resolve(CLIENT_ROOT, '..', 'aqua-talent-service')

// Evidence is NEVER overwritten: every Playwright invocation writes into its own folder
// artifacts/qa-evidence/AT2-QA-001/runs/<run id>/ (screenshots, API and DB captures, logs, traces,
// reports, including everything from failed tests). The run id is chosen once, by the main process,
// and handed to the workers through the environment. If a folder with that id already exists, a
// numeric suffix is added so an existing run can never be reused.
export const EVIDENCE_BASE = path.join(CLIENT_ROOT, 'artifacts', 'qa-evidence', TICKET)

function chooseRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
  const label = process.env.AT2_RUN_LABEL ? `-${process.env.AT2_RUN_LABEL.replace(/[^a-zA-Z0-9_-]/g, '')}` : ''
  const base = `run-${stamp}${label}`
  let candidate = base
  let counter = 1

  while (fs.existsSync(path.join(EVIDENCE_BASE, 'runs', candidate))) {
    counter += 1
    candidate = `${base}-${counter}`
  }

  return candidate
}

process.env.AT2_RUN_ID ??= chooseRunId()

export const RUN_ID = process.env.AT2_RUN_ID
export const EVIDENCE_ROOT = path.join(EVIDENCE_BASE, 'runs', RUN_ID)
export const RUN_DIR = path.join(CLIENT_ROOT, 'e2e', '.run')
export const CREDENTIALS_FILE = path.join(RUN_DIR, 'credentials.json')

// The three portals run as three dev servers (VITE_PORTAL_TYPE), all talking to the one QA backend.
export const PORTALS = {
  student: 'http://localhost:5173',
  company: 'http://localhost:5174',
  admin: 'http://localhost:5175',
} as const

export const API = 'http://localhost:3001/api'
export const TOKEN_KEY = 'aqua_talent_token'

// Every record the suite creates carries this prefix, so cleanup is scoped to exactly those.
export const E2E_PREFIX = 'qae2e'
