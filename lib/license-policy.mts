import { ResponseError, SocketSdk } from '@socketsecurity/sdk'
import type { QueryParams } from '@socketsecurity/sdk'

import { UpstreamHttpError } from './tool-outcome.mts'

export interface LicensePolicyClientConfig {
  baseUrl: string
  userAgent?: string | undefined
  // Socket access token, sent as `Authorization: Bearer <token>`.
  authToken: string
}

// The policy body `POST /v0/license-policy` takes: license IDs, license
// classes and PURL globs to allow or warn on, plus `options`. Anything found
// in a package that neither list covers is a violation.
export interface LicensePolicyBody {
  allow: string[]
  warn: string[]
  monitor?: string[] | undefined
  options: string[]
}

// One license finding, as one NDJSON row lists it. `level` is `violation`,
// `warning` or `monitor`; `purl` names the package file the license data came
// from.
export interface LicensePolicyViolation {
  filepathOrProvenance: string[]
  level: string
  purl: string
  spdxAtomOrExtraData: string
  violationExplanation: string
  [key: string]: unknown
}

// The org's stored license policy, from `viewLicensePolicy`. Lists the API
// has not set come back as null.
export interface StoredLicensePolicy {
  allow: string[] | null
  warn: string[] | null
  monitor: string[] | null
  deny: string[] | null
  options: string[] | null
  [key: string]: unknown
}

type SdkResult<T> =
  | { success: true; data: T }
  | {
      success: false
      status: number
      error: string
      cause?: string | undefined
    }

function createSdk(config: LicensePolicyClientConfig): SocketSdk {
  return new SocketSdk(config.authToken, {
    authScheme: 'bearer',
    // The SDK's base URL carries the `/v0/` segment; ours is the bare origin.
    baseUrl: `${config.baseUrl.replace(/\/$/u, '')}/v0/`,
    // One attempt: the agent decides whether to retry, and a 100-unit call
    // must not be repeated behind its back.
    retries: 0,
    ...(config.userAgent ? { userAgent: config.userAgent } : {}),
  })
}

// Run one SDK call and turn its failures into the errors the tools classify:
// an `UpstreamHttpError` for an HTTP error status, a plain Error otherwise.
async function callSdk<T>(
  endpoint: string,
  call: () => Promise<SdkResult<T>>,
): Promise<T> {
  let result: SdkResult<T>
  try {
    result = await call()
  } catch (e) {
    // The SDK throws on a 5xx and keeps the response on the cause.
    if (e instanceof Error && e.cause instanceof ResponseError) {
      const { response } = e.cause
      throw new UpstreamHttpError(
        response.status,
        `${endpoint} endpoint ${response.status}: ${response.text()}`,
      )
    }
    throw e
  }
  if (!result.success) {
    if (result.status < 400) {
      throw new Error(result.error, { cause: result.cause })
    }
    throw new UpstreamHttpError(
      result.status,
      `${endpoint} endpoint ${result.status}: ${result.error}`,
    )
  }
  return result.data
}

/**
 * Check packages against a license policy via the Socket SDK's
 * `licensePolicy()` (`POST /v0/license-policy`, Beta, 100 quota units). The
 * API answers with one NDJSON row per package, in no set order; each row lists
 * that package's findings and is empty when everything is allowed.
 */
export async function fetchLicensePolicyViolations(
  config: LicensePolicyClientConfig,
  purls: readonly string[],
  policy: LicensePolicyBody,
): Promise<LicensePolicyViolation[][]> {
  const sdk = createSdk(config)
  const rows = await callSdk('license-policy', () =>
    sdk.licensePolicy({
      components: purls.map(purl => ({ purl })),
      ...policy,
    }),
  )
  // The SDK types each NDJSON line as one violation record, but the API sends
  // an array of them per package.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above; the API's own e2e tests pin one array per package.
  return rows as unknown as LicensePolicyViolation[][]
}

/**
 * Read an organization's license policy via the Socket SDK's
 * `viewLicensePolicy()` (`GET
 * /v0/orgs/{org_slug}/settings/license-policy/view`, Beta, 1 quota unit).
 */
export async function fetchOrgLicensePolicy(
  config: LicensePolicyClientConfig,
  orgSlug: string,
): Promise<StoredLicensePolicy> {
  const sdk = createSdk(config)
  const data = await callSdk('license-policy view', () =>
    sdk.viewLicensePolicy(orgSlug),
  )
  return data as StoredLicensePolicy
}

/**
 * Look up license IDs or names via the Socket SDK's `licenseMetadata()` (`POST
 * /v0/license-metadata`, 1 quota unit, at most 100 items). The API rejects the
 * whole request when any one item is not a recognized license.
 */
export async function fetchLicenseMetadata(
  config: LicensePolicyClientConfig,
  licenses: readonly string[],
): Promise<unknown> {
  const sdk = createSdk(config)
  return await callSdk('license-metadata', () =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the API takes a JSON array of strings; the SDK types the body as a record but sends it as JSON unchanged.
    sdk.licenseMetadata(licenses as unknown as QueryParams),
  )
}
