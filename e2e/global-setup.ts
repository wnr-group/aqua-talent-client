import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { API, CREDENTIALS_FILE, E2E_PREFIX, EVIDENCE_ROOT, PORTALS, RUN_DIR } from './support/env'
import { dbEvidence } from './support/db'

// Runs once before the suite. It REFUSES to start unless the whole stack is the isolated QA stack,
// removes data left by an earlier e2e run (prefix-scoped), creates a QA admin with a fresh random
// password (direct database write: there is no API for creating an admin), and records the
// environment facts as evidence.

export default async function globalSetup(): Promise<void> {
  const health = (await (await fetch(`${API}/health`)).json()) as { databaseName?: string; databaseHost?: string; status?: string }

  if (health.databaseName !== 'at2_qa_test' || health.databaseHost !== '127.0.0.1') {
    throw new Error(`Refusing to run: the backend reports database ${health.databaseName}@${health.databaseHost}, not the isolated QA database`)
  }

  const portalStatus: Record<string, number> = {}

  for (const [name, url] of Object.entries(PORTALS)) {
    const response = await fetch(url)
    portalStatus[name] = response.status

    if (response.status !== 200) {
      throw new Error(`Portal ${name} (${url}) answered ${response.status}`)
    }
  }

  // Isolation facts straight from the guarded evidence CLI (it runs the full isolation guard).
  const target = dbEvidence<Record<string, unknown>>('target')

  dbEvidence('purge-prefix', [E2E_PREFIX])

  fs.mkdirSync(RUN_DIR, { recursive: true })
  const username = `${E2E_PREFIX}_admin_${crypto.randomBytes(3).toString('hex')}`
  const password = crypto.randomBytes(12).toString('hex')

  dbEvidence('create-admin', [username], { QA_ADMIN_PASSWORD: password })
  fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify({ username, password }))

  const logs = path.join(EVIDENCE_ROOT, 'logs')
  fs.mkdirSync(logs, { recursive: true })
  fs.writeFileSync(
    path.join(logs, 'environment.json'),
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        backendHealth: health,
        portals: portalStatus,
        database: target,
        note: 'Isolation verified by the guarded evidence CLI before the suite started. No credentials are recorded here.',
      },
      null,
      2,
    ),
  )
}
