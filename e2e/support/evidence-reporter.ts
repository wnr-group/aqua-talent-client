import fs from 'node:fs'
import path from 'node:path'
import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter'
import { EVIDENCE_BASE, EVIDENCE_ROOT, RUN_ID, TICKET } from './env'

// Builds the evidence index and report from what ACTUALLY ran. It never turns a missing test, a
// failed test or a missing evidence item into a pass:
//   - a test row is "evidence complete" only if it passed AND every evidence kind it declared exists;
//   - an AC is "ready for closeout review" only if every one of its test cases (including the cases
//     the approved clarifications require) is evidence complete.
// Final AC status (PASSED etc.) remains a human closeout decision under the agreed rules.
//
// Two outputs:
//   1. THIS run:  runs/<run id>/evidence-index.json and final-evidence-report.md
//   2. CUMULATIVE: evidence-index.json, final-evidence-report.md and runs.json in the evidence base
//      (the latest result per test case across all runs, citing the run folder that holds its files).
// Evidence files are never overwritten: each run writes only inside its own folder.
//
// Simulated-response UI checks (TC ids starting "SIM-") are reported in their own section and are
// EXCLUDED from every acceptance-criterion status.

interface EvidenceFile {
  kind: string
  label: string
  file: string
}

interface Row {
  ac: string
  tc: string
  title: string
  result: string
  needs: string[]
  evidenceComplete: boolean
  files: EvidenceFile[]
  error?: string
  executedAt: string
  runId: string
  tracePath?: string
}

interface RunRecord {
  runId: string
  startedAt: string
  endedAt: string
  total: number
  passed: number
  failed: number
}

const BASE_INDEX = path.join(EVIDENCE_BASE, 'evidence-index.json')
const BASE_REPORT = path.join(EVIDENCE_BASE, 'final-evidence-report.md')
const BASE_RUNS = path.join(EVIDENCE_BASE, 'runs.json')

// Every approved AC. An AC with no executed test case is reported as NOT STARTED, never omitted.
const ALL_ACS = [
  'AC-1.1', 'AC-1.2', 'AC-1.3', 'AC-1.4',
  'AC-2.1a', 'AC-2.1b', 'AC-2.2', 'AC-2.3', 'AC-2.4', 'AC-2.5a', 'AC-2.5b',
  'AC-3.1', 'AC-3.2', 'AC-3.3',
  'AC-4.1', 'AC-4.2', 'AC-4.3', 'AC-4.4', 'AC-4.5', 'AC-4.6', 'AC-4.7',
  'AC-5.1', 'AC-5.2', 'AC-5.3', 'AC-5.4', 'AC-5.5',
  'AC-6.1', 'AC-6.2', 'AC-6.3', 'AC-6.4', 'AC-6.5', 'AC-6.6',
  'AC-7.1', 'AC-7.2', 'AC-7.3', 'AC-7.4', 'AC-7.5', 'AC-7.6', 'AC-7.7', 'AC-7.8',
]

// Test cases the approved clarifications require for an AC. If one of them has not been executed
// yet, the AC cannot be "ready for closeout review" no matter how many other cases passed.
// Parts that cannot be verified without an external dependency that has not been provided. They are
// reported as BLOCKED no matter what else passed; cases that ran (deny paths) stay listed as evidence.
const BLOCKED_ACS: Record<string, string> = {
  'AC-2.1b': 'resume/video upload and real downloadability need a test S3 bucket (not provided); only the authorization deny paths were exercised',
  'AC-2.5b': 'company logo upload and its public retrieval need a test S3 bucket (not provided)',
}

const REQUIRED_CASES: Record<string, string[]> = {
  'AC-1.1': ['TC-1.1-1'],
  'AC-1.2': ['TC-1.2-1'],
  'AC-1.3': ['TC-1.3-1', 'TC-1.3-2', 'TC-1.3-3'],
  'AC-1.4': ['TC-1.4-1', 'TC-1.4-2'], // full flow; rejected / free-email / duplicate negatives
  'AC-2.1a': ['TC-2.1-1', 'TC-2.1-2'], // persistence after reload and re-login; invalid edits refused
  'AC-2.2': ['TC-2.2-1'],
  'AC-2.3': ['TC-2.3-1'],
  'AC-2.4': ['TC-2.4-1', 'TC-2.4-2'], // lifecycle; rejected/closed/pending not visible
  'AC-2.5a': ['TC-2.5-1', 'TC-2.5-2'],
  'AC-6.1': ['TC-6.1-1'],
  'AC-6.2': ['TC-6.2-1', 'TC-6.2-2'], // companies; jobs
  'AC-6.3': ['TC-6.3-1'],
  'AC-6.4': ['TC-6.4-1'],
  'AC-6.5': ['TC-6.5-1', 'TC-6.5-2'], // plans; add-ons
  'AC-3.1': ['TC-3.1-1', 'TC-3.1-2'], // successful login per role; failed logins issue no token
  'AC-3.2': ['TC-3.2-1', 'TC-3.2-2'], // backend role isolation with genuine tokens; UI role redirects
  'AC-3.3': ['TC-3.3-1', 'TC-3.3-2'], // student AND company
  'AC-4.1': ['TC-4.1-1'], // approved-only listing and detail; other states hidden
  'AC-4.2': ['TC-4.2-1'], // UI apply, duplicate and invalid attempts refused
  'AC-4.3': ['TC-4.3-1'], // backend refusal at the free limit, UI message, nothing created
  'AC-4.4': ['TC-4.4-1'], // withdraw / reapply on the same record; invalid withdrawals refused
  'AC-4.5': ['TC-4.5-1'], // hired student blocked in UI and API
  'AC-4.7': ['TC-4.7-1'], // admin/company status changes visible in the student portal
  'AC-5.1': ['TC-5.1-1'],
  'AC-5.2': ['TC-5.2-1'],
  'AC-5.3': ['TC-5.3-1'],
  'AC-5.4': ['TC-5.4-1'],
  'AC-5.5': ['TC-5.5-1'],
  'AC-6.6': ['TC-6.6-1'], // smoke, non-blocking
}

// Parts of an AC that this suite cannot demonstrate in a browser; they stay visible as gaps.
const KNOWN_GAPS: Record<string, string> = {
  'AC-3.3': 'known UI limitation: an already-open page of a suspended user is only signed out on its next request',
  'AC-4.6': 'the zone-lookup FAILURE case needs a fault injected into the backend: covered by service tests only, not by a browser test',
  'AC-1.3': 'concurrent duplicate registrations are covered by service tests only, not by a browser test',
  'AC-1.4': 'company registration orphan cleanup (R1) was added locally on 2026-12-10 and is covered by service tests (tests/r1-company-registration.test.js, with a real two-request race); the browser AC-1.4 specs have NOT been re-run against it yet',
  'AC-6.5': '"a deactivated plan cannot be purchased" is covered by a service test with a SIMULATED gateway (tests/ac-6-5-inactive-plan.test.js), not by a browser test',
  'AC-2.4': 'closed/unpublished/rejected/pending visibility was verified for students and the public; the company-side job list UI was not screenshotted',
  'AC-4.2': 'the company portal does NOT show a pending application until the admin has reviewed it (same rule as AC-6.3); verified as the actual behaviour, the AC wording "pending in the company portal" needs confirmation',
  'AC-4.3': 'the upgrade/unlock PURCHASE from the limit message is a payment flow (AC-7.x, blocked); only the refusal and the UI message are verified here',
  'AC-4.4': 'whether a withdrawn application should give its quota back is UNKNOWN; the current behaviour is recorded as a probe, not judged',
  'AC-4.7': 'in-app notifications and emails for status changes are NOT VERIFIED (outside this batch)',
  'AC-5.3': 'recorded, not judged: closing a job does not reject interview_scheduled / offer_extended applications, and an existing applicant can still open a closed job',
  'AC-6.6': 'smoke check only (non-blocking); the zone effect on student access is covered by AC-4.6',
  'AC-7.5': 'NOT STARTED (needs the authorised sandbox). Client side only, SIMULATED (not acceptance evidence): plan purchases now use the shared post-checkout verify rule and their own planGuard (SIM-PLAN-1..10). Known limits: "Check status" re-reads the account but does not clear the lock until reload; after a verified payment with a failed refresh, plan Buy buttons stay enabled on stale data',
}

function annotation(test: TestCase, type: string): string {
  return test.annotations.find((a) => a.type === type)?.description ?? ''
}

function readJson<T>(file: string, fallback: T): T {
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : fallback
}

function acStatus(ac: string, acRows: Row[]): string {
  if (BLOCKED_ACS[ac]) return `BLOCKED (${BLOCKED_ACS[ac]})`
  if (acRows.length === 0) return 'NOT STARTED (no test case executed)'
  if (acRows.some((r) => r.result === 'failed' || r.result === 'timedOut')) return 'FAILED'

  const missing = (REQUIRED_CASES[ac] ?? []).filter((tc) => !acRows.some((r) => r.tc === tc))
  if (missing.length > 0) return `NOT VERIFIED (required case not executed: ${missing.join(', ')})`

  if (acRows.every((r) => r.evidenceComplete)) return 'READY FOR CLOSEOUT REVIEW'
  return 'NOT VERIFIED'
}

function renderReport(title: string, rows: Row[], runs: RunRecord[], scope: string): string {
  const sorted = [...rows].sort((a, b) => a.tc.localeCompare(b.tc, undefined, { numeric: true }))
  const acceptance = sorted.filter((r) => !r.tc.startsWith('SIM-'))
  const simulated = sorted.filter((r) => r.tc.startsWith('SIM-'))

  const byAc = new Map<string, Row[]>()
  for (const row of acceptance) {
    byAc.set(row.ac, [...(byAc.get(row.ac) ?? []), row])
  }

  const count = (r: Row, kind: string) => r.files.filter((f) => f.kind === kind).length
  const tableRow = (r: Row) =>
    `| ${r.tc} | ${r.ac} | ${r.result} | ${r.evidenceComplete ? 'yes' : 'NO'} | ${count(r, 'screenshot')} | ${count(r, 'api')} | ${count(r, 'db')} | ${r.runId} | ${r.title.replace(/\|/g, '/')} |`

  return [
    `# ${TICKET}: ${title}`,
    '',
    `Generated: ${new Date().toISOString()}`,
    `Scope: ${scope}`,
    '',
    'This report lists only tests that actually ran in the real browser against the isolated QA stack.',
    'An AC is never marked PASSED here: "READY FOR CLOSEOUT REVIEW" means every one of its executed test',
    'cases passed with every declared evidence item present, and every required case exists.',
    'Anything not listed was not executed. Simulated-response checks are excluded from all AC statuses.',
    '',
    '## Runs',
    '',
    '| Run | Started | Total | Passed | Failed |',
    '|---|---|---|---|---|',
    ...runs.map((r) => `| ${r.runId} | ${r.startedAt} | ${r.total} | ${r.passed} | ${r.failed} |`),
    '',
    '## Acceptance criteria',
    '',
    '| AC | Status | Test cases | Known gap (not demonstrated by this suite) |',
    '|---|---|---|---|',
    ...ALL_ACS.map((ac) => {
      const acRows = byAc.get(ac) ?? []
      return `| ${ac} | ${acStatus(ac, acRows)} | ${acRows.map((r) => r.tc).join(', ') || 'none'} | ${KNOWN_GAPS[ac] ?? ''} |`
    }),
    '',
    '## Acceptance test cases and evidence',
    '',
    '| TC | AC | Result | Evidence complete | Screenshots | API | DB | Run | Title |',
    '|---|---|---|---|---|---|---|---|---|',
    ...acceptance.map(tableRow),
    '',
    '## SIMULATED UI checks (NOT acceptance evidence, excluded from every AC status above)',
    '',
    simulated.length === 0 ? 'None executed in this scope.' : '| TC | AC | Result | Evidence complete | Screenshots | API | DB | Run | Title |',
    ...(simulated.length === 0 ? [] : ['|---|---|---|---|---|---|---|---|---|', ...simulated.map(tableRow)]),
    '',
    '## Evidence files (paths relative to the evidence base folder)',
    '',
    ...sorted.flatMap((r) => [
      `### ${r.tc} (${r.ac}): ${r.result}${r.tc.startsWith('SIM-') ? '  [SIMULATED]' : ''}`,
      ...r.files.map((f) => `- ${f.kind}: \`${f.file}\` (${f.label})`),
      r.tracePath ? `- trace: \`${r.tracePath}\`` : '',
      r.error ? `- error: ${r.error}` : '',
      '',
    ]),
  ].join('\n')
}

// One line per AC for people who track closeout in a spreadsheet (opens in Excel). No AT2 workbook exists;
// this is generated from the same executed-test data as the report, never edited by hand.
function renderTracker(rows: Row[]): string {
  const acceptance = rows.filter((r) => !r.tc.startsWith('SIM-'))
  const csv = (value: string | number): string => `"${String(value).replace(/"/g, '""')}"`
  const header = ['AC', 'Status (report wording, not a PASS)', 'Test cases executed', 'Case results', 'Screenshots', 'API captures', 'DB captures', 'Latest run(s)', 'Known gap / blocked part', 'Final closeout decision (human)']
  const lines = [header.map(csv).join(',')]

  for (const ac of ALL_ACS) {
    const acRows = acceptance.filter((r) => r.ac === ac)
    const count = (kind: string) => acRows.reduce((sum, r) => sum + r.files.filter((f) => f.kind === kind).length, 0)

    lines.push(
      [
        ac,
        acStatus(ac, acRows),
        acRows.map((r) => r.tc).join('; '),
        acRows.map((r) => `${r.tc}=${r.result}`).join('; '),
        count('screenshot'),
        count('api'),
        count('db'),
        [...new Set(acRows.map((r) => r.runId))].join('; '),
        BLOCKED_ACS[ac] ?? KNOWN_GAPS[ac] ?? '',
        '', // filled in by the reviewer at closeout
      ]
        .map(csv)
        .join(','),
    )
  }

  return lines.join('\r\n')
}

export default class EvidenceReporter implements Reporter {
  private rows = new Map<string, Row>()
  private startedAt = new Date().toISOString()

  onBegin(): void {
    fs.mkdirSync(EVIDENCE_ROOT, { recursive: true })
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const tc = annotation(test, 'TC')

    if (!tc) {
      return
    }

    // The structured evidence path is recorded by the evidence helper as an EVIDENCE annotation.
    // Paths are relative to THIS run's folder; they are re-based onto the evidence base below.
    const files: EvidenceFile[] = []

    for (const note of test.annotations.filter((a) => a.type === 'EVIDENCE')) {
      try {
        const item = JSON.parse(note.description ?? '{}') as EvidenceFile

        if (item.kind && item.file && fs.existsSync(path.join(EVIDENCE_ROOT, item.file))) {
          files.push({ ...item, file: `runs/${RUN_ID}/${item.file}` })
        }
      } catch {
        // an unreadable annotation is simply not counted as evidence
      }
    }

    const trace = result.attachments.find((a) => a.name === 'trace' && a.path)
    const needs = annotation(test, 'NEEDS').split(',').filter(Boolean)
    const complete = result.status === 'passed' && needs.every((kind) => files.some((f) => f.kind === kind))

    this.rows.set(tc, {
      ac: annotation(test, 'AC'),
      tc,
      title: test.title,
      result: result.status,
      needs,
      evidenceComplete: complete,
      files,
      error: result.error?.message?.split('\n')[0],
      executedAt: new Date().toISOString(),
      runId: RUN_ID,
      tracePath: trace?.path ? path.relative(EVIDENCE_BASE, trace.path).replace(/\\/g, '/') : undefined,
    })
  }

  onEnd(): void {
    const thisRun = [...this.rows.values()]
    const record: RunRecord = {
      runId: RUN_ID,
      startedAt: this.startedAt,
      endedAt: new Date().toISOString(),
      total: thisRun.length,
      passed: thisRun.filter((r) => r.result === 'passed').length,
      failed: thisRun.filter((r) => r.result !== 'passed').length,
    }

    // 1. This run only.
    fs.writeFileSync(path.join(EVIDENCE_ROOT, 'evidence-index.json'), JSON.stringify(thisRun, null, 2))
    fs.writeFileSync(path.join(EVIDENCE_ROOT, 'final-evidence-report.md'), renderReport('evidence report for this run', thisRun, [record], `run ${RUN_ID} only`))

    // 2. Cumulative: the latest result per test case across every run (history is kept in runs.json
    //    and in every run folder; nothing is deleted).
    const merged = new Map<string, Row>()
    for (const row of readJson<Row[]>(BASE_INDEX, [])) merged.set(row.tc, row)
    for (const row of thisRun) merged.set(row.tc, row)

    const runs = readJson<RunRecord[]>(BASE_RUNS, []).filter((r) => r.runId !== RUN_ID)
    runs.push(record)

    fs.writeFileSync(BASE_RUNS, JSON.stringify(runs, null, 2))
    fs.writeFileSync(BASE_INDEX, JSON.stringify([...merged.values()], null, 2))
    fs.writeFileSync(BASE_REPORT, renderReport('cumulative evidence report (latest result per test case, all runs)', [...merged.values()], runs, 'all runs'))
    fs.writeFileSync(path.join(EVIDENCE_BASE, 'ac-tracker.csv'), renderTracker([...merged.values()]))
  }
}
