import { EventEmitter } from 'node:events'

import { afterEach, expect, test, vi } from 'vitest'

import {
  GREP_MAX_CONCURRENT,
  runGrepInWorker,
} from '../../../lib/package-file-grep-worker.mts'

// Keep termination separate from exit so the test controls the race.
const workers: EventEmitter[] = []
vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    constructor() {
      super()
      workers.push(this)
    }
    terminate() {}
  },
}))

afterEach(() => {
  vi.useRealTimers()
  for (const worker of workers.splice(0)) {
    worker.emit('exit')
  }
})

test('keeps timed-out workers counted until they exit', async () => {
  vi.useFakeTimers()
  const search = () =>
    runGrepInWorker({
      cap: 1,
      flags: '',
      pattern: 'needle',
      text: 'needle',
      timeoutMs: 50,
    })
  const pending = Array.from({ length: GREP_MAX_CONCURRENT }, search)
  vi.advanceTimersByTime(50)
  await expect(Promise.all(pending)).resolves.toEqual(
    Array.from({ length: GREP_MAX_CONCURRENT }, () => ({ kind: 'timeout' })),
  )

  const blocked = search()
  expect(workers).toHaveLength(GREP_MAX_CONCURRENT)
  await expect(blocked).resolves.toEqual({ kind: 'busy' })

  workers[0]!.emit('exit')
  const next = search()
  expect(workers).toHaveLength(GREP_MAX_CONCURRENT + 1)
  workers.at(-1)!.emit('message', { clipped: false, matchIndexes: [0] })
  await expect(next).resolves.toEqual({
    kind: 'matches',
    clipped: false,
    matchIndexes: [0],
  })
})
