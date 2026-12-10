import { test, expect, loginOnPortal, callApi, adminCredentials } from '../support/fixtures'
import { PORTALS } from '../support/env'
import { dbFind } from '../support/db'
import { adminToken, makeStudent, makeApprovedCompany, createJob } from '../support/world'

// AC-6.6 (smoke, non-blocking): zones, countries and the plan-zone mapping managed by the admin. UI, API and
// database are compared; duplicates, invalid input, in-use deletions and non-admin tokens are refused.
// Any security or integrity defect found here is still reported.

interface ZoneDoc { _id: string; name: string; description: string }
interface CountryDoc { _id: string; zoneId: string; countryName: string }
interface PlanZoneDoc { planId: string; zoneId: string }

const zoneByName = (name: string): ZoneDoc | undefined => dbFind<ZoneDoc>('zones', { name }).docs[0]
const countriesOf = (zoneId: string): CountryDoc[] => dbFind<CountryDoc>('zone_countries', { zoneId: { $oid: zoneId } }).docs
const planZonesOf = (planId: string): PlanZoneDoc[] => dbFind<PlanZoneDoc>('plan_zones', { planId: { $oid: planId } }).docs

test('TC-6.6-1: admin creates zones and countries, maps a plan to zones; invalid, duplicate and in-use changes are refused', async ({ page, request, ev }) => {
  const e = ev('AC-6.6', 'TC-6.6-1', ['screenshot', 'api', 'db'])
  test.setTimeout(240_000)
  const admin = await adminToken(request)
  const tag = Date.now().toString(36)
  const zoneName = `QAE2E Zone ${tag}`
  const otherZoneName = `QAE2E Zone B ${tag}`
  const countryName = `QAE2E Land ${tag}`

  // Zone: create, then duplicate and invalid input are refused.
  const created = await callApi(request, e, 'admin creates a zone', 'POST', '/admin/zones', { token: admin, body: { name: zoneName, description: 'QA zone for the smoke test' } })
  expect(created.status).toBe(201)
  const zone = zoneByName(zoneName) as ZoneDoc
  await e.db('stored zone', zone)
  expect(zone.description).toBe('QA zone for the smoke test')
  expect((await callApi(request, e, 'duplicate zone name is refused', 'POST', '/admin/zones', { token: admin, body: { name: zoneName, description: 'again' } })).status).toBe(409)
  expect((await callApi(request, e, 'zone without a description is refused', 'POST', '/admin/zones', { token: admin, body: { name: `QAE2E NoDesc ${tag}` } })).status).toBe(400)
  expect(dbFind('zones', { name: { $regex: tag } }).count).toBe(1)
  expect((await callApi(request, e, 'second zone for the plan mapping', 'POST', '/admin/zones', { token: admin, body: { name: otherZoneName, description: 'QA zone B' } })).status).toBe(201)
  const otherZone = zoneByName(otherZoneName) as ZoneDoc

  // Country: add, duplicate, missing name, unknown zone.
  const country = await callApi(request, e, 'admin adds a country to the zone', 'POST', `/admin/zones/${zone._id}/countries`, { token: admin, body: { countryName } })
  expect(country.status).toBe(201)
  await e.db('stored countries of the zone', countriesOf(zone._id))
  expect(countriesOf(zone._id).map((c) => c.countryName)).toEqual([countryName])
  expect((await callApi(request, e, 'duplicate country is refused', 'POST', `/admin/zones/${zone._id}/countries`, { token: admin, body: { countryName } })).status).toBe(409)
  expect((await callApi(request, e, 'country without a name is refused', 'POST', `/admin/zones/${zone._id}/countries`, { token: admin, body: {} })).status).toBe(400)
  expect((await callApi(request, e, 'country on an invalid zone id is refused', 'POST', '/admin/zones/not-an-id/countries', { token: admin, body: { countryName: 'x' } })).status).toBe(400)
  expect(countriesOf(zone._id)).toHaveLength(1)

  // UI: the real admin portal lists the zone and its country.
  const adminLogin = adminCredentials()
  await loginOnPortal(page, 'admin', adminLogin.username, adminLogin.password)
  await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${PORTALS.admin}/zones`)
  await expect(page.getByText(zoneName).first()).toBeVisible()
  await expect(page.getByText(countryName).first()).toBeVisible()
  await e.shot(page, 'admin portal: zone and country are listed')

  // Plan-zone mapping: a plan restricted to one zone.
  const plan = await callApi(request, e, 'admin creates a plan for the mapping', 'POST', '/admin/subscription-plans', {
    token: admin,
    body: { name: `QAE2E Zone plan ${tag}`, description: 'QA plan for the zone mapping', priceINR: 100, priceUSD: 2, maxApplications: 5, features: [] },
  })
  expect(plan.status).toBe(201)
  const planId = (dbFind<{ _id: string }>('availableservices', { name: `QAE2E Zone plan ${tag}` }).docs[0] as { _id: string })._id
  expect(planId).toMatch(/^[a-f0-9]{24}$/)

  const mapped = await callApi(request, e, 'admin maps the plan to one zone', 'PUT', `/admin/plans/${planId}/zones`, { token: admin, body: { zoneIds: [zone._id], allZonesIncluded: false } })
  expect(mapped.status).toBe(200)
  await e.db('stored plan-zone mapping', planZonesOf(planId))
  expect(planZonesOf(planId).map((p) => String(p.zoneId))).toEqual([zone._id])
  const read = await callApi(request, e, 'admin reads the plan zones', 'GET', `/admin/plans/${planId}/zones`, { token: admin })
  expect(read.status).toBe(200)
  expect(JSON.stringify(read.body)).toContain(zone._id)
  expect(JSON.stringify(read.body)).not.toContain(otherZone._id)

  expect((await callApi(request, e, 'mapping with an unknown zone id is refused', 'PUT', `/admin/plans/${planId}/zones`, { token: admin, body: { zoneIds: ['0123456789abcdef01234567'], allZonesIncluded: false } })).status).toBe(400)
  expect((await callApi(request, e, 'mapping with zoneIds that is not an array is refused', 'PUT', `/admin/plans/${planId}/zones`, { token: admin, body: { zoneIds: 'nope', allZonesIncluded: false } })).status).toBe(400)
  expect(planZonesOf(planId).map((p) => String(p.zoneId))).toEqual([zone._id])

  // In-use protection: a zone assigned to a plan, and a country that has a job, cannot be removed.
  const inPlan = await callApi(request, e, 'deleting a zone that is assigned to a plan is refused', 'DELETE', `/admin/zones/${zone._id}`, { token: admin })
  expect(inPlan.status).toBe(400)
  expect(zoneByName(zoneName)).toBeTruthy()

  const company = await makeApprovedCompany(request, e, admin)
  const country2 = await callApi(request, e, 'a second country in zone B', 'POST', `/admin/zones/${otherZone._id}/countries`, { token: admin, body: { countryName: `QAE2E Land B ${tag}` } })
  expect(country2.status).toBe(201)
  const country2Doc = countriesOf(otherZone._id)[0]
  await createJob(request, e, company.token, 'zoned', { countryId: country2Doc._id })
  expect((await callApi(request, e, 'removing a country that has a job is refused', 'DELETE', `/admin/zones/${otherZone._id}/countries/${country2Doc._id}`, { token: admin })).status).toBe(400)
  expect((await callApi(request, e, 'deleting a zone whose country has a job is refused', 'DELETE', `/admin/zones/${otherZone._id}`, { token: admin })).status).toBe(400)
  expect(countriesOf(otherZone._id)).toHaveLength(1)
  await e.db('zone B still has its country (in-use protection held)', countriesOf(otherZone._id))

  // Authorization: only an admin can manage zones and mappings.
  const student = await makeStudent(request, e)
  for (const [label, who] of [['student', student.token], ['company', company.token]] as const) {
    expect((await callApi(request, e, `${label} cannot create a zone`, 'POST', '/admin/zones', { token: who, body: { name: `QAE2E Hack ${tag}`, description: 'x' } })).status).toBe(403)
    expect((await callApi(request, e, `${label} cannot change plan zones`, 'PUT', `/admin/plans/${planId}/zones`, { token: who, body: { zoneIds: [], allZonesIncluded: true } })).status).toBe(403)
  }

  expect((await callApi(request, e, 'creating a zone needs a token', 'POST', '/admin/zones', { body: { name: `QAE2E Hack ${tag}`, description: 'x' } })).status).toBe(401)
  expect(dbFind('zones', { name: { $regex: `Hack ${tag}` } }).count).toBe(0)
  expect(planZonesOf(planId).map((p) => String(p.zoneId))).toEqual([zone._id])

  // Clean removal of an unused country works (positive delete path).
  const removeCountry = await callApi(request, e, 'admin removes the unused country', 'DELETE', `/admin/zones/${zone._id}/countries/${countriesOf(zone._id)[0]._id}`, { token: admin })
  expect(removeCountry.status).toBe(200)
  expect(countriesOf(zone._id)).toHaveLength(0)
})
