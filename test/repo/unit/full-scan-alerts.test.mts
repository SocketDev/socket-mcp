import { PassThrough } from 'node:stream'

import nock from 'nock'
import { afterEach, beforeEach, expect, test } from 'vitest'

import { fetchFullScanAlertCounts } from '../../../lib/full-scan-alerts.mts'

const API = 'https://api.socket.dev'

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

test('fails, rather than return partial counts, when the deadline cuts the stream', async () => {
  // A stream that sends one artifact and then stalls.
  const body = new PassThrough()
  body.write(`${JSON.stringify({ type: 'npm', name: 'a', alerts: [] })}\n`)
  nock(API)
    .get('/v0/orgs/my-org/full-scans/scan-1')
    .query(true)
    .reply(200, body)

  const controller = new AbortController()
  setTimeout(() => controller.abort(), 50)
  await expect(
    fetchFullScanAlertCounts(
      { baseUrl: API, authToken: 'tok', signal: controller.signal },
      'my-org',
      'scan-1',
    ),
  ).rejects.toMatchObject({ name: 'AbortError' })
  body.destroy()
})

test('reports a 4xx with its status and a bounded body', async () => {
  nock(API)
    .get('/v0/orgs/my-org/full-scans/scan-1')
    .query(true)
    .reply(404, 'x'.repeat(10_000))

  await expect(
    fetchFullScanAlertCounts(
      { baseUrl: API, authToken: 'tok' },
      'my-org',
      'scan-1',
    ),
  ).rejects.toMatchObject({
    status: 404,
    message: `full-scan endpoint 404: ${'x'.repeat(4096)}`,
  })
})
