/**
 * @file Run model-written JavaScript inside a QuickJS WebAssembly VM, in a
 *   worker thread of its own. The guest gets a bare ECMAScript global: no
 *   `fetch`, `process`, `require`, module loader, timers or `console`. It
 *   reaches the host only through the async functions the caller passes in,
 *   which run on the calling thread; every value crosses as a JSON string.
 *   The worker is what makes the limits hold. The main thread owns the
 *   deadline and terminates the worker when it passes, so nothing the guest
 *   does, including wedging the VM itself, can block the server's event loop.
 *   Inside the worker, WebAssembly memory growth is capped, since QuickJS's
 *   own memory limit counts allocations rather than bytes in this build.
 */

import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from 'node:worker_threads'

import {
  isFail,
  newQuickJSWASMModuleFromVariant,
} from 'quickjs-emscripten-core'
import type { QuickJSDeferredPromise } from 'quickjs-emscripten-core'

import { errorMessage } from '@socketsecurity/lib/errors/message'

// One JSON argument in, one JSON value out. A rejection reaches the guest as
// an `Error` carrying the rejection's message.
export type HostFunction = (arg: unknown) => Promise<unknown>

export interface SandboxOptions {
  // Exposed to the guest as async functions of the same name.
  readonly hostFunctions?: Readonly<Record<string, HostFunction>> | undefined
  // Cap on the VM's WebAssembly memory, which starts at 16 MiB.
  readonly memoryLimitBytes: number
  // Guest source evaluated before the model's code, in the same scope.
  readonly prelude?: string | undefined
  readonly timeoutMs: number
}

// `value` is the JSON text of what the model's function returned.
export type SandboxResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string }

const WORKER_FLAG = 'socketMcpCodemodeSandbox'

interface SandboxJob {
  readonly [WORKER_FLAG]: true
  readonly code: string
  readonly hostNames: readonly string[]
  readonly memoryLimitBytes: number
  readonly prelude: string
}

type WorkerMessage =
  | {
      readonly type: 'call'
      readonly id: number
      readonly name: string
      readonly arg: string
    }
  | { readonly type: 'done'; readonly result: SandboxResult }

interface WasmMemory {
  readonly buffer: ArrayBuffer
  grow(delta: number): number
}

interface HostReply {
  readonly id: number
  readonly ok: boolean
  readonly text: string
}

// QuickJS's own stack cap. It has to trip before V8's stack does under the
// recursing interpreter: at 128 KiB, `JSON.parse('['.repeat(1e6))` already
// overflows V8 first. 64 KiB still allows about 370 nested guest calls.
const MAX_STACK_BYTES = 64 * 1024

// The worker's own JS heap: the bundle, the QuickJS glue and host strings in
// transit. WebAssembly memory is not counted here.
const WORKER_HEAP_MB = 128

const WASM_PAGE_BYTES = 64 * 1024

/**
 * Evaluate `code`, an async arrow function expression, and answer the JSON of
 * its resolved value. Never throws: guest errors, timeouts, memory exhaustion
 * and a crashed worker come back as `{ ok: false }`.
 */
export function runInSandbox(
  code: string,
  options: SandboxOptions,
): Promise<SandboxResult> {
  const hostFunctions = options.hostFunctions ?? {}
  const job: SandboxJob = {
    [WORKER_FLAG]: true,
    code,
    hostNames: Object.keys(hostFunctions),
    memoryLimitBytes: options.memoryLimitBytes,
    prelude: options.prelude ?? '',
  }
  // The bundle maps `import.meta.filename` to `dist/index.cjs`, whose entry
  // starts only the worker half when it loads off the main thread.
  const worker = new Worker(import.meta.filename, {
    resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    // Piped and discarded: in stdio mode the process's stdout is the MCP
    // channel, and a crashing VM prints its abort message.
    stderr: true,
    stdout: true,
    workerData: job,
  })
  worker.stdout.resume()
  worker.stderr.resume()
  return new Promise(resolve => {
    let finished = false
    const finish = (result: SandboxResult): void => {
      if (finished) {
        return
      }
      finished = true
      clearTimeout(timer)
      void worker.terminate()
      resolve(result)
    }
    const timer = setTimeout(
      () =>
        finish({ ok: false, error: `Timed out after ${options.timeoutMs}ms` }),
      options.timeoutMs,
    )
    worker.on('message', (message: WorkerMessage) => {
      if (message.type === 'done') {
        finish(message.result)
        return
      }
      const { id, name, arg } = message
      Promise.resolve()
        .then(() => hostFunctions[name]!(JSON.parse(arg)))
        .then(value => JSON.stringify(value) ?? 'null')
        .then(
          (text): HostReply => ({ id, ok: true, text }),
          (error: unknown): HostReply => ({
            id,
            ok: false,
            text: errorMessage(error),
          }),
        )
        .then(reply => {
          if (!finished) {
            worker.postMessage(reply)
          }
        })
    })
    worker.on('error', error =>
      finish({ ok: false, error: `Sandbox failed: ${errorMessage(error)}` }),
    )
    worker.on('exit', () =>
      finish({ ok: false, error: 'Sandbox exited without a result' }),
    )
  })
}

// The worker half. Nothing is disposed: the main thread terminates the worker
// as soon as it reports, and that frees the VM with it.
async function runSandboxJob(job: SandboxJob): Promise<SandboxResult> {
  capWasmMemory(job.memoryLimitBytes)
  // The single-file variant embeds the WebAssembly binary in its JS, so the
  // bundle needs no separate .wasm file.
  const module = await newQuickJSWASMModuleFromVariant(
    import('@jitl/quickjs-singlefile-cjs-release-sync'),
  )
  const runtime = module.newRuntime()
  runtime.setMaxStackSize(MAX_STACK_BYTES)
  const context = runtime.newContext()
  const pending = new Map<number, QuickJSDeferredPromise>()
  let nextId = 0
  parentPort!.on('message', ({ id, ok, text }: HostReply) => {
    const deferred = pending.get(id)!
    pending.delete(id)
    const handle = context.newString(text)
    if (ok) {
      deferred.resolve(handle)
    } else {
      deferred.reject(handle)
    }
    handle.dispose()
    runtime.executePendingJobs()
  })
  for (const name of job.hostNames) {
    const handle = context.newFunction(`__host_${name}`, argHandle => {
      const id = nextId++
      const deferred = context.newPromise()
      pending.set(id, deferred)
      const message: WorkerMessage = {
        type: 'call',
        id,
        name,
        arg: context.getString(argHandle),
      }
      parentPort!.postMessage(message)
      return deferred.handle
    })
    context.setProp(context.global, `__host_${name}`, handle)
    handle.dispose()
  }
  const evaluated = context.evalCode(
    wrapGuestCode(job.code, job.hostNames, job.prelude),
    'codemode.js',
  )
  if (isFail(evaluated)) {
    return {
      ok: false,
      error: describeGuestError(context.dump(evaluated.error)),
    }
  }
  const settled = context.resolvePromise(evaluated.value)
  runtime.executePendingJobs()
  const outcome = await settled
  if (isFail(outcome)) {
    return { ok: false, error: describeGuestError(context.dump(outcome.error)) }
  }
  return { ok: true, value: context.getString(outcome.value) }
}

// The VM's WebAssembly memory grows on demand up to 2 GiB. Refusing growth
// past the cap makes QuickJS's allocator fail, which it reports as an
// out-of-memory error. Patching the prototype is safe only because this
// worker runs nothing else.
function capWasmMemory(limitBytes: number): void {
  // The repo's type libraries don't declare the WebAssembly global.
  const { prototype } = (
    Reflect.get(globalThis, 'WebAssembly') as {
      Memory: { prototype: WasmMemory }
    }
  ).Memory
  const grow = prototype.grow
  prototype.grow = function (this: WasmMemory, delta: number) {
    if (this.buffer.byteLength + delta * WASM_PAGE_BYTES > limitBytes) {
      throw new RangeError('Sandbox memory limit reached')
    }
    return grow.call(this, delta)
  }
}

function describeGuestError(error: unknown): string {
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

if (!isMainThread && Reflect.get(Object(workerData), WORKER_FLAG) === true) {
  void runSandboxJob(workerData as SandboxJob).then(
    result => parentPort!.postMessage({ type: 'done', result }),
    (error: unknown) =>
      parentPort!.postMessage({
        type: 'done',
        result: { ok: false, error: errorMessage(error) },
      }),
  )
}
