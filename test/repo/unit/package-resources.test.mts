import { ResourceNotFoundError } from '@modelcontextprotocol/server'
import { PurlError } from '@socketregistry/packageurl-js'
import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import {
  packagePurl,
  parsePackageResourceUri,
  readPackageFileList,
  readPackageResource,
} from '../../../lib/package-resources.mts'
import { buildPurl } from '../../../lib/purl.mts'
import { definePackageFilesTool } from '../../../lib/tool-package-files.mts'

const API = 'https://api.socket.dev'
const CTX = { accessToken: 'tok' }

function fileListPath(purl: string): string {
  return `/v0/purl/file-list/${encodeURIComponent(purl)}`
}

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('readPackageFileList npm platform qualifier', () => {
  test.each([
    ['explicit npm', 'pkg:npm/lodash@4.17.21?platform=linux-arm64'],
    [
      'default npm',
      buildPurl('npm', 'lodash', '4.17.21', { platform: 'linux-arm64' }),
    ],
    ['scoped npm', 'pkg:npm/%40babel/core@7.26.0?platform=linux-arm64'],
  ] as const)(
    'rejects a platform qualifier on %s before any API request',
    async (_label, purl) => {
      const scope = nock(API).get(fileListPath(purl)).reply(200, { files: [] })
      const listing = readPackageFileList(purl, CTX)
      await expect(listing).rejects.toBeInstanceOf(PurlError)
      await expect(listing).rejects.toThrow(/omit platform/i)
      expect(scope.isDone()).toBe(false)
    },
  )

  test('keeps a valid Open VSX platform qualifier', async () => {
    const purl = buildPurl('openvsx', 'meta/pyrefly', '1.0.0', {
      platform: 'linux-x64',
    })
    nock(API)
      .get(fileListPath(purl))
      .reply(200, {
        files: [
          {
            path: 'extension/package.json',
            type: 'file',
            size: 12,
            hash: 'Qa',
          },
        ],
      })

    const result = await readPackageFileList(purl, CTX)
    expect(result.fileCount).toBe(1)
    expect(result.purl).toBe(purl)
  })
})

describe('package file resources npm platform qualifier', () => {
  test.each([
    'socket://package/npm/lodash@4.17.21/files?platform=linux-arm64',
    'socket://package/npm/%40babel/core@7.26.0/files?platform=linux-arm64',
    'socket://package/npm/lodash@4.17.21/files/package/index.js?platform=linux-arm64',
  ])('rejects %s as invalid caller input', async uri => {
    const ref = parsePackageResourceUri(uri)
    expect(ref).toBeDefined()
    if (!ref) {
      return
    }
    const scope = nock(API)
      .get(fileListPath(packagePurl(uri, ref.pkg)))
      .reply(200, { files: [] })
    const error = await readPackageResource(uri, ref, CTX).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(ResourceNotFoundError)
    expect((error as ResourceNotFoundError).message).toMatch(/omit platform/i)
    expect(scope.isDone()).toBe(false)
  })
})

describe('package_files npm platform qualifier', () => {
  test.each([
    [
      'explicit npm',
      {
        ecosystem: 'npm',
        depname: 'lodash',
        version: '4.17.21',
        platform: 'linux-arm64',
      },
    ],
    [
      'default npm',
      { depname: 'lodash', version: '4.17.21', platform: 'linux-arm64' },
    ],
    [
      'scoped npm',
      {
        depname: '@babel/core',
        version: '7.26.0',
        platform: 'linux-arm64',
      },
    ],
  ] as const)(
    'returns an omit-platform error for %s without calling the API',
    async (_label, args) => {
      const purl = buildPurl(
        'ecosystem' in args ? args.ecosystem : 'npm',
        args.depname,
        args.version,
        { platform: args.platform },
      )
      const scope = nock(API).get(fileListPath(purl)).reply(200, { files: [] })
      const result = await definePackageFilesTool().handler(args, CTX)
      expect(result.isError).toBe(true)
      expect(result.content[0]!.text).toMatch(/omit platform/i)
      expect(scope.isDone()).toBe(false)
    },
  )
})
