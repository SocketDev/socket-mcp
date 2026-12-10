import { describe, expect, test } from 'vitest'

import { runInSandbox } from '../../../lib/codemode-sandbox.mts'
import type { SandboxOptions } from '../../../lib/codemode-sandbox.mts'

const limits: SandboxOptions = {
  memoryLimitBytes: 32 * 1024 * 1024,
  timeoutMs: 1_000,
}

describe('runInSandbox', () => {
  test('answers the JSON of the resolved value', async () => {
    expect(await runInSandbox('async () => ({ sum: 1 + 2 })', limits)).toEqual({
      ok: true,
      value: '{"sum":3}',
    })
  })

  test('exposes no host capabilities to the guest', async () => {
    const result = await runInSandbox(
      `async () => ({
        globals: [typeof fetch, typeof process, typeof require, typeof module,
          typeof console, typeof setTimeout, typeof XMLHttpRequest, typeof WebAssembly],
        viaFunction: Function('return typeof process')(),
        viaConstructor: (() => {}).constructor('return typeof globalThis.process')(),
        viaThis: (function () { return typeof this.require })(),
        importFs: await import('fs').then(() => 'loaded', e => String(e)),
        importProcess: await import('node:process').then(() => 'loaded', e => String(e)),
      })`,
      limits,
    )
    expect(result.ok).toBe(true)
    expect(JSON.parse(result.ok ? result.value : '{}')).toEqual({
      globals: Array(8).fill('undefined'),
      viaFunction: 'undefined',
      viaConstructor: 'undefined',
      viaThis: 'undefined',
      importFs: "ReferenceError: could not load module 'fs'",
      importProcess: "ReferenceError: could not load module 'node:process'",
    })
  })

  test('passes JSON values both ways through host functions', async () => {
    const seen: unknown[] = []
    const result = await runInSandbox(
      'async () => Promise.all([echo({ n: 1 }), echo([2])])',
      {
        ...limits,
        hostFunctions: {
          async echo(arg) {
            seen.push(arg)
            return { echoed: arg }
          },
        },
      },
    )
    expect(seen).toEqual([{ n: 1 }, [2]])
    expect(result).toEqual({
      ok: true,
      value: '[{"echoed":{"n":1}},{"echoed":[2]}]',
    })
  })

  test('turns a host rejection into a catchable guest Error', async () => {
    const result = await runInSandbox(
      'async () => { try { await denied() } catch (e) { return [e instanceof Error, e.message] } }',
      {
        ...limits,
        hostFunctions: {
          async denied() {
            throw new Error('refused on the host')
          },
        },
      },
    )
    expect(result).toEqual({ ok: true, value: '[true,"refused on the host"]' })
  })

  test('reports a guest exception', async () => {
    expect(
      await runInSandbox('async () => { throw new RangeError("bad") }', limits),
    ).toEqual({ ok: false, error: 'RangeError: bad' })
  })

  test('refuses code that is not a function', async () => {
    const result = await runInSandbox('42', limits)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toMatch(/async arrow function/)
  })

  test.each([
    ['a synchronous infinite loop', 'async () => { while (true) {} }'],
    ['a loop after a host call', 'async () => { await tick(); for (;;) {} }'],
    ['a promise that never settles', 'async () => new Promise(() => {})'],
  ])('stops %s at the deadline', async (_name, code) => {
    const started = Date.now()
    const result = await runInSandbox(code, {
      ...limits,
      hostFunctions: { tick: async () => 0 },
    })
    expect(result).toEqual({ ok: false, error: 'Timed out after 1000ms' })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  test.each([
    ['arrays', 'new Array(1e5).fill(a.length)'],
    // A megabyte string per step reached 2 GiB under QuickJS's own limit,
    // which counts allocations rather than bytes.
    ['megabyte strings', '"y".repeat(1 << 20)'],
  ])('stops %s at the memory limit', async (_name, item) => {
    const started = Date.now()
    const result = await runInSandbox(
      `async () => { const a = []; let n = 0; try { for (;;) { a.push(${item}); n++ } } catch (e) { return [String(e), n] } }`,
      { ...limits, timeoutMs: 10_000 },
    )
    expect(result.ok).toBe(true)
    const [error, count] = JSON.parse(result.ok ? result.value : '[]')
    expect(error).toBe('InternalError: out of memory')
    expect(count).toBeLessThan(64)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  test('fails a host reply that no longer fits in a full heap', async () => {
    const result = await runInSandbox(
      `async () => {
        const a = []
        try { for (;;) a.push("y".repeat(1 << 20)) } catch {}
        return (await big()).length
      }`,
      { ...limits, hostFunctions: { big: async () => 'z'.repeat(4 << 20) } },
    )
    expect(result.ok).toBe(false)
  })

  test('keeps the event loop free while the guest spins', async () => {
    let ticks = 0
    const interval = setInterval(() => {
      ticks += 1
    }, 50)
    try {
      await runInSandbox('async () => { for (;;) {} }', limits)
    } finally {
      clearInterval(interval)
    }
    expect(ticks).toBeGreaterThan(5)
  })

  test('rejects into the guest when a host value is not JSON', async () => {
    const result = await runInSandbox(
      'async () => { try { await big() } catch (e) { return e.message } }',
      { ...limits, hostFunctions: { big: async () => 10n } },
    )
    expect(result).toEqual({
      ok: true,
      value: '"Do not know how to serialize a BigInt"',
    })
  })

  test.each([
    ['unbounded recursion', 'async () => { const f = () => f(); f() }'],
    ['deeply nested JSON', 'async () => JSON.parse("[".repeat(1e6))'],
  ])('stops %s with a guest stack overflow', async (_name, code) => {
    const result = await runInSandbox(code, limits)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toMatch(/stack overflow/)
  })

  test('keeps no state between runs', async () => {
    await runInSandbox('async () => { globalThis.leak = 1 }', limits)
    expect(await runInSandbox('async () => typeof leak', limits)).toEqual({
      ok: true,
      value: '"undefined"',
    })
  })
})
