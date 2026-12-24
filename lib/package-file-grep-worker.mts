import { Worker } from 'node:worker_threads'

import { errorMessage } from '@socketsecurity/lib/errors/message'

export const GREP_MAX_PATTERN_LENGTH = 1000
export const GREP_MAX_LINE_LENGTH = 10_000
export const GREP_TIMEOUT_MS = 1000
export const GREP_MAX_CONCURRENT = 4

export interface GrepWorkerRequest {
  cap: number
  flags: string
  pattern: string
  text: string
  timeoutMs?: number | undefined
}

interface GrepMatches {
  clipped: boolean
  matchIndexes: number[]
}

export type GrepWorkerResult =
  | { kind: 'busy' }
  | { kind: 'error'; message: string }
  | ({ kind: 'matches' } & GrepMatches)
  | { kind: 'timeout' }

// Runs in the worker, so it must stay self-contained: the bundler never sees
// it as code. A backtracking pattern can spin here without stalling the main
// event loop, and terminate() interrupts it mid-match.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads')
const { cap, flags, maxLineLength, pattern, text } = workerData
const lines = text.split(/\\r?\\n/)
const re = new RegExp(pattern, flags)
const matchIndexes = []
let clipped = false
for (let index = 0; index < lines.length; index += 1) {
  let line = lines[index]
  if (line.length > maxLineLength) {
    line = line.slice(0, maxLineLength)
    clipped = true
  }
  if (re.test(line)) {
    matchIndexes.push(index)
    if (matchIndexes.length >= cap) {
      break
    }
  }
}
parentPort.postMessage({ clipped, matchIndexes })
`

let active = 0

function isGrepMatches(value: unknown): value is GrepMatches {
  return (
    value !== null &&
    typeof value === 'object' &&
    'clipped' in value &&
    typeof value.clipped === 'boolean' &&
    'matchIndexes' in value &&
    Array.isArray(value.matchIndexes) &&
    value.matchIndexes.every(Number.isSafeInteger)
  )
}

export function runGrepInWorker(
  request: GrepWorkerRequest,
): Promise<GrepWorkerResult> {
  if (active >= GREP_MAX_CONCURRENT) {
    return Promise.resolve({ kind: 'busy' })
  }
  const { cap, flags, pattern, text } = request
  const timeoutMs = request.timeoutMs ?? GREP_TIMEOUT_MS
  return new Promise<GrepWorkerResult>(resolve => {
    let settled = false
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      resourceLimits: {
        maxOldGenerationSizeMb: 64,
        maxYoungGenerationSizeMb: 16,
        stackSizeMb: 4,
      },
      stderr: true,
      stdout: true,
      workerData: {
        cap,
        flags,
        maxLineLength: GREP_MAX_LINE_LENGTH,
        pattern,
        text,
      },
    })
    active += 1
    const finish = (result: GrepWorkerResult): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      resolve(result)
    }
    const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs)
    worker.once('message', (value: unknown) => {
      finish(
        isGrepMatches(value)
          ? { ...value, kind: 'matches' }
          : { kind: 'error', message: 'unexpected worker reply' },
      )
    })
    worker.once('error', e => {
      finish({ kind: 'error', message: errorMessage(e) })
    })
    worker.once('exit', () => {
      // Termination is asynchronous. Keep the slot until the thread is gone.
      active -= 1
      finish({ kind: 'error', message: 'search worker exited early' })
    })
  })
}
