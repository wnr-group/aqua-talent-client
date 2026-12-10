import { test, expect, loginOnPortal } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { planWithoutFeatures, removePlan } from '../support/db'
import { makeStudent } from '../support/world'

// Regression test for the student SubscriptionPage crash (separate bug fix, not part of G5):
// an active plan stored WITHOUT a `features` list (missing or null) used to blank the whole page
// ("Cannot read properties of undefined (reading 'filter')"). The page must render and show the plan.
// This is a bug regression record; it is not one of the acceptance criteria.

for (const mode of ['missing', 'null'] as const) {
  test(`TC-BUG-SUB-${mode}: subscription page renders when a plan's features are ${mode}`, async ({ page, request, ev }) => {
    const e = ev('BUG-SUBPAGE-FEATURES', `TC-BUG-SUB-${mode}`, ['screenshot', 'db'])
    const plan = planWithoutFeatures(mode)
    await e.db(`plan stored with features ${mode}`, plan)
    expect(plan.name).toContain('no-features')

    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))

    try {
      const student = await makeStudent(request, e)
      await loginOnPortal(page, 'student', student.identity.username, student.identity.password)
      await expect(page).toHaveURL(/dashboard/)
      await page.goto(`${PORTALS.student}/subscription`)

      await expect(page.getByRole('heading', { name: 'Subscription', exact: true })).toBeVisible()
      // The plan appears as a card heading and again in the comparison table; the card is the proof it rendered.
      await expect(page.getByRole('heading', { name: plan.name })).toBeVisible()
      await e.shot(page, `subscription page renders, plan with features ${mode} listed`)

      expect(pageErrors.filter((m) => /reading 'filter'/.test(m))).toEqual([])
    } finally {
      removePlan(plan.name)
    }
  })
}
