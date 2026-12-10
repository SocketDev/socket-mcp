/**
 * @file Run model-written JavaScript inside a QuickJS WebAssembly VM. The
 *   guest gets a bare ECMAScript global: no `fetch`, `process`, `require`,
 *   module loader, timers or `console`. It reaches the host only through the
 *   async functions the caller passes in, and every value crosses the boundary
 *   as a JSON string. Each run instantiates its own WebAssembly module (about
 *   2 ms), so runs share no heap, and a run that leaves the VM in a bad state
 *   is dropped with its module.
 */

import {
  isFail,
  newQuickJSWASMModuleFromVariant,
} from 'quickjs-emscripten-core'
import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
} from 'quickjs-emscripten-core'

import { errorMessage } from '@socketsecurity/lib/errors/message'

// One JSON argument in, one JSON value out. A rejection reaches the guest as
// an `Error` carrying the rejection's message.
export type HostFunction = (arg: unknown) => Promise<unknown>

export interface SandboxOptions {
  // Exposed to the guest as async functions of the same name.
  readonly hostFunctions?: Readonly<Record<string, HostFunction>> | undefined
  readonly memoryLimitBytes: number
  // Guest source evaluated before the model's code, in the same scope.
  readonly prelude?: string | undefined
  readonly timeoutMs: number
}

// `value` is the JSON text of what the model's function returned.
export type SandboxResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string }

// QuickJS's own stack cap. It has to trip before V8's stack does under the
// recursing interpreter: at 128 KiB, `JSON.parse('['.repeat(1e6))` already
// overflows V8 first. 64 KiB still allows about 370 nested guest calls.
const MAX_STACK_BYTES = 64 * 1024

/**
 * Evaluate `code`, an async arrow function expression, and answer the JSON of
 * its resolved value. Never throws: guest errors, timeouts and memory
 * exhaustion come back as `{ ok: false }`.
 */
export async function runInSandbox(
  code: string,
  options: SandboxOptions,
): Promise<SandboxResult> {
  const deadline = Date.now() + options.timeoutMs
  // The single-file variant embeds the WebAssembly binary in its JS, so the
  // bundle needs no separate .wasm file.
  const module = await newQuickJSWASMModuleFromVariant(
    import('@jitl/quickjs-singlefile-cjs-release-sync'),
  )
  const runtime = module.newRuntime()
  runtime.setMemoryLimit(options.memoryLimitBytes)
  runtime.setMaxStackSize(MAX_STACK_BYTES)
  // Checked periodically while guest code runs, so a synchronous infinite
  // loop is cut off at the deadline even though it blocks the host thread.
  runtime.setInterruptHandler(() => Date.now() > deadline)
  const context = runtime.newContext()
  const hostNames = Object.keys(options.hostFunctions ?? {})
  const pending = new Set<QuickJSDeferredPromise>()
  let finished = false
  let timer: NodeJS.Timeout | undefined
  try {
    for (const name of hostNames) {
      const fn = options.hostFunctions![name]!
      const handle = context.newFunction(`__host_${name}`, argHandle => {
        // Argument handles die when this callback returns, so read it now.
        const argText = context.getString(argHandle)
        const deferred = context.newPromise()
        pending.add(deferred)
        const settle = (ok: boolean, text: string): void => {
          if (finished) {
            return
          }
          const valueHandle = context.newString(text)
          if (ok) {
            deferred.resolve(valueHandle)
          } else {
            deferred.reject(valueHandle)
          }
          valueHandle.dispose()
          runtime.executePendingJobs()
        }
        Promise.resolve()
          .then(() => fn(JSON.parse(argText)))
          .then(
            value => settle(true, JSON.stringify(value) ?? 'null'),
            (error: unknown) => settle(false, errorMessage(error)),
          )
        return deferred.handle
      })
      context.setProp(context.global, `__host_${name}`, handle)
      handle.dispose()
    }
    const evaluated = context.evalCode(
      wrapGuestCode(code, hostNames, options.prelude ?? ''),
      'codemode.js',
    )
    if (isFail(evaluated)) {
      return { ok: false, error: describeGuestError(context, evaluated.error) }
    }
    const settled = context.resolvePromise(evaluated.value)
    evaluated.value.dispose()
    runtime.executePendingJobs()
    const timedOut = new Promise<undefined>(resolve => {
      timer = setTimeout(
        () => resolve(undefined),
        Math.max(0, deadline - Date.now()),
      )
    })
    const outcome = await Promise.race([settled, timedOut])
    if (!outcome || Date.now() > deadline) {
      outcome?.dispose()
      return { ok: false, error: `Timed out after ${options.timeoutMs}ms` }
    }
    if (isFail(outcome)) {
      return { ok: false, error: describeGuestError(context, outcome.error) }
    }
    const value = context.getString(outcome.value)
    outcome.value.dispose()
    return { ok: true, value }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  } finally {
    finished = true
    clearTimeout(timer)
    try {
      for (const deferred of pending) {
        deferred.dispose()
      }
      context.dispose()
      runtime.dispose()
    } catch {
      // QuickJS asserts its object list is empty on dispose, which a run cut
      // off mid-job can violate. The module is this run's alone, so dropping
      // it frees everything.
    }
  }
}

function describeGuestError(
  context: QuickJSContext,
  handle: QuickJSHandle,
): string {
  const error: unknown = context.dump(handle)
  handle.dispose()
  if (error !== null && typeof error === 'object') {
    const name: unknown = Reflect.get(error, 'name')
    const message: unknown = Reflect.get(error, 'message')
    if (typeof message === 'string') {
      return `${typeof name === 'string' ? name : 'Error'}: ${message}`
    }
  }
  return String(error)
}

// The guest program: an async wrapper per host function that turns its
// JSON-string interface into plain values, then the prelude, then the model's
// function. The model's code is pasted in as source, which is fine: the VM is
// the boundary, so the code can do nothing here it could not do in its own
// body. The newline before `)` keeps a trailing `//` comment from eating it.
function wrapGuestCode(
  code: string,
  hostNames: readonly string[],
  prelude: string,
): string {
  const bindings = hostNames.map(
    name => `const ${name} = async arg => {
  try {
    return JSON.parse(await __host_${name}(JSON.stringify(arg ?? null)))
  } catch (e) {
    throw e instanceof Error ? e : new Error(String(e))
  }
}`,
  )
  return `(async () => {
${bindings.join('\n')}
${prelude}
const __fn = (${code}
)
if (typeof __fn !== 'function') {
  throw new TypeError('code must be an async arrow function, e.g. async () => { ... }')
}
return JSON.stringify(await __fn()) ?? 'undefined'
})()`
}
