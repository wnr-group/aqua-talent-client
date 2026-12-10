import fs from 'node:fs'
import path from 'node:path'
import type { Page, TestInfo } from '@playwright/test'
import { EVIDENCE_ROOT } from './env'

// Evidence helper. Everything it writes lives under artifacts/qa-evidence/AT2-QA-001/ in the
// agreed structure (screenshots/AC-x.y/, api-evidence/AC-x.y/, db-evidence/AC-x.y/, logs/) and is
// attached to the Playwright test so the evidence reporter can build the index and the report.
//
// Screenshots always come from the real running portal. API and database captures are redacted
// before they are written: tokens, passwords, hashes, signatures and JWT-shaped strings never reach disk.

export type EvidenceKind = 'screenshot' | 'api' | 'db'

const SENSITIVE_KEY = /pass(word)?|token|authorization|secret|signature|hash|cookie/i
const JWT_SHAPE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g

export function redact(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(JWT_SHAPE, '[REDACTED_JWT]')
  }

  if (Array.isArray(value)) {
    return value.map(redact)
  }

  if (value && typeof value === 'object') {
    const clean: Record<string, unknown> = {}

    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      clean[key] = SENSITIVE_KEY.test(key) ? '[REDACTED]' : redact(inner)
    }

    return clean
  }

  return value
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
}

export interface ApiCapture {
  method: string
  url: string
  status: number
  requestBody?: unknown
  responseBody?: unknown
  /** Set only when the request was re-sent after a connection reset that happened before any HTTP exchange. */
  retriedAfterConnectionReset?: number
}

export class Evidence {
  private counters: Record<EvidenceKind, number> = { screenshot: 0, api: 0, db: 0 }

  constructor(
    private readonly testInfo: TestInfo,
    readonly ac: string,
    readonly tc: string,
  ) {}

  /** Simulated-response checks (AC id "SIM-...") are kept apart from acceptance evidence. */
  private get simulated(): boolean {
    return this.ac.startsWith('SIM')
  }

  private folder(area: string): string {
    const dir = this.simulated
      ? path.join(EVIDENCE_ROOT, 'simulated', area, this.ac)
      : path.join(EVIDENCE_ROOT, area, this.ac)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  private nextNumber(kind: EvidenceKind): string {
    this.counters[kind] += 1
    return String(this.counters[kind]).padStart(2, '0')
  }

  private async attach(kind: EvidenceKind, label: string, file: string, contentType: string): Promise<void> {
    await this.testInfo.attach(`${kind}:${this.tc}:${label}`, { path: file, contentType })

    // The report cites the structured evidence path (screenshots/AC-x.y/...), not Playwright's copy.
    this.testInfo.annotations.push({
      type: 'EVIDENCE',
      description: JSON.stringify({ kind, label, file: path.relative(EVIDENCE_ROOT, file).replace(/\\/g, '/') }),
    })
  }

  /** A full-viewport screenshot of the real application at this moment. */
  async shot(page: Page, label: string): Promise<string> {
    // Let page transitions and fade-in animations finish so the screenshot shows the settled page.
    await page.waitForLoadState('networkidle').catch(() => undefined)
    await page.waitForTimeout(900)

    const file = path.join(this.folder('screenshots'), `${this.tc}-${this.nextNumber('screenshot')}-${slug(label)}.png`)

    // Simulated checks carry a visible banner, so a screenshot can never be mistaken for acceptance evidence.
    if (this.simulated) {
      await page.evaluate(() => {
        const banner = document.createElement('div')
        banner.id = '__simulated_banner'
        banner.textContent = 'SIMULATED RESPONSES: NOT ACCEPTANCE EVIDENCE'
        banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#b91c1c;color:#fff;font:700 14px sans-serif;text-align:center;padding:6px'
        document.body.appendChild(banner)
      })
    }

    await page.screenshot({ path: file, fullPage: false })

    if (this.simulated) {
      await page.evaluate(() => document.getElementById('__simulated_banner')?.remove())
    }
    await this.attach('screenshot', label, file, 'image/png')
    return file
  }

  /** A redacted API request/response record (status code and body are the deciding evidence). */
  async api(label: string, capture: ApiCapture): Promise<string> {
    const file = path.join(this.folder('api-evidence'), `${this.tc}-${this.nextNumber('api')}-${slug(label)}.json`)
    const record = redact({ capturedAt: new Date().toISOString(), label, ...capture })
    fs.writeFileSync(file, JSON.stringify(record, null, 2))
    await this.attach('api', label, file, 'application/json')
    return file
  }

  /** A redacted database read from the guarded evidence CLI. */
  async db(label: string, data: unknown): Promise<string> {
    const file = path.join(this.folder('db-evidence'), `${this.tc}-${this.nextNumber('db')}-${slug(label)}.json`)
    const record = redact({ capturedAt: new Date().toISOString(), label, data })
    fs.writeFileSync(file, JSON.stringify(record, null, 2))
    await this.attach('db', label, file, 'application/json')
    return file
  }
}
