import { describe, expect, test } from 'vitest'

import { runInSandbox } from '../../../lib/codemode-sandbox.mts'
import type { SandboxOptions } from '../../../lib/codemode-sandbox.mts'

const limits: SandboxOptions = {
  memoryLimitBytes: 16 * 1024 * 1024,
  timeoutMs: 500,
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
    expect(result).toEqual({ ok: false, error: 'Timed out after 500ms' })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  test('stops a run that exceeds the memory limit', async () => {
    const result = await runInSandbox(
      'async () => { const a = []; for (;;) a.push(new Array(1e5).fill(a.length)) }',
      { ...limits, timeoutMs: 10_000 },
    )
    expect(result).toEqual({ ok: false, error: 'InternalError: out of memory' })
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
