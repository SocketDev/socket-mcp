import crypto from 'node:crypto'
import { createServer } from 'node:http'
import type { Server } from 'node:http'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler } from '@modelcontextprotocol/server'
import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { routeRequest } from '../../../lib/http-server.mts'
import {
  createConfiguredServer,
  setStaticApiKey,
} from '../../../lib/server.mts'
import { PATCH_SKILL_URI, WATCH_SKILL_URI } from '../../../lib/skills.mts'

const API = 'https://api.socket.dev'
const BLOB_HOST = 'https://socketusercontent.com'
const MODERN = '2026-07-28'
const LEGACY = '2025-11-25'
const MODERN_META = {
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': {
    name: 'resources-test',
    version: '1',
  },
  'io.modelcontextprotocol/protocolVersion': MODERN,
}
const TOKEN = 'synthetic_resources_caller_token'
const PURL = 'pkg:npm/left-pad@1.3.0'
const BASE_URI = 'socket://package/npm/left-pad@1.3.0'
// 1x1 PNG, with a NUL in the first 4 KB so it reads as binary.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

type Era = typeof MODERN | typeof LEGACY
type RpcResponse = {
  result?: Record<string, any>
  error?: { code: number; message: string }
}

let httpServer: Server | undefined
let endpoint = ''

beforeEach(async () => {
  // The shared operator key must never answer an anonymous caller.
  setStaticApiKey('synthetic_shared_operator_key', { shared: true })
  const handler = toNodeHandler(
    createMcpHandler(context => createConfiguredServer(context, 'http')),
  )
  let port = 0
  httpServer = createServer((request, response) => {
    void routeRequest(handler, request, response, port)
  })
  const active = httpServer
  await new Promise<void>((resolve, reject) => {
    active.once('error', reject)
    active.listen(0, '127.0.0.1', () => {
      active.off('error', reject)
      resolve()
    })
  })
  const address = active.address()
  port = typeof address === 'object' && address !== null ? address.port : 0
  endpoint = `http://127.0.0.1:${port}/`
  nock.disableNetConnect()
  nock.enableNetConnect(/^127\.0\.0\.1(?::\d+)?$/u)
})

afterEach(async () => {
  nock.cleanAll()
  nock.enableNetConnect()
  if (httpServer) {
    const active = httpServer
    active.closeAllConnections()
    await new Promise<void>(resolve => active.close(() => resolve()))
    httpServer = undefined
  }
  setStaticApiKey('')
})

async function rpc(
  era: Era,
  method: string,
  params: Record<string, unknown> = {},
  options: { token?: string | undefined; name?: string | undefined } = {},
): Promise<RpcResponse> {
  const token = 'token' in options ? options.token : TOKEN
  const modern = era === MODERN
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': era,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(modern ? { 'mcp-method': method } : {}),
      ...(modern && options.name ? { 'mcp-name': options.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: modern ? { ...params, _meta: MODERN_META } : params,
    }),
  })
  const text = await response.text()
  const data = text.startsWith('{')
    ? text
    : text
        .split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trim())
        .pop()!
  return JSON.parse(data) as RpcResponse
}

function read(era: Era, uri: string, token?: string | undefined) {
  return rpc(
    era,
    'resources/read',
    { uri },
    token === undefined ? { name: uri } : { name: uri, token },
  )
}

function callTool(era: Era, name: string, args: Record<string, unknown>) {
  return rpc(era, 'tools/call', { name, arguments: args }, { name })
}

function hashOf(body: string | Uint8Array): string {
  return `Q${crypto.hash('sha256', body, 'base64url')}`
}

function mockListing(
  files: Array<{ path: string; size: number; hash: string }>,
  times = 1,
): nock.Scope {
  return nock(API)
    .get(`/v0/purl/file-list/${encodeURIComponent(PURL)}`)
    .matchHeader('authorization', `Bearer ${TOKEN}`)
    .times(times)
    .reply(200, { files: files.map(f => ({ ...f, type: 'file' })) })
}

describe.each([MODERN, LEGACY] as const)('resources over %s', era => {
  test('advertises the resources capability on the handshake', async () => {
    const handshake =
      era === MODERN
        ? await rpc(era, 'server/discover')
        : await rpc(era, 'initialize', {
            protocolVersion: LEGACY,
            capabilities: {},
            clientInfo: { name: 'resources-test', version: '1' },
          })
    expect(handshake.result?.['capabilities']?.resources).toEqual({
      listChanged: false,
    })
  })

  test('lists skill files with metadata and the package templates', async () => {
    const list = await rpc(era, 'resources/list')
    const resources = list.result?.['resources'] as Array<Record<string, any>>
    expect(resources.map(r => r['uri'])).toEqual(
      expect.arrayContaining([WATCH_SKILL_URI, PATCH_SKILL_URI]),
    )
    for (const resource of resources) {
      expect(resource['title']).toEqual(expect.any(String))
      expect(resource['size']).toBeGreaterThan(0)
      expect(resource['annotations']).toEqual({ audience: ['assistant'] })
    }
    expect(list.result?.['ttlMs']).toBeGreaterThan(0)
    expect(list.result?.['cacheScope']).toBe('public')

    const templates = await rpc(era, 'resources/templates/list')
    expect(
      (templates.result!['resourceTemplates'] as Array<Record<string, any>>)
        .map(t => t['uriTemplate'])
        .toSorted(),
    ).toEqual([
      'socket://package/{ecosystem}/{name}@{version}',
      'socket://package/{ecosystem}/{name}@{version}/files',
      'socket://package/{ecosystem}/{name}@{version}/files/{path}',
    ])
  })

  test('reads a skill file with cache fields and annotations', async () => {
    const result = await read(era, WATCH_SKILL_URI)
    expect(result.result?.['ttlMs']).toBeGreaterThan(0)
    expect(result.result?.['cacheScope']).toBe('public')
    expect(result.result?.['contents'][0]).toMatchObject({
      uri: WATCH_SKILL_URI,
      mimeType: 'text/markdown',
      annotations: { audience: ['assistant'] },
    })
  })

  test('reads the listing, a text file and a binary blob', async () => {
    const textHash = hashOf('module.exports = pad\n')
    const pngHash = hashOf(PNG)
    mockListing(
      [
        { path: 'package/index.js', size: 22, hash: textHash },
        { path: 'package/logo.png', size: PNG.length, hash: pngHash },
      ],
      3,
    )
    nock(BLOB_HOST)
      .get(`/blob/${textHash}`)
      .reply(200, 'module.exports = pad\n')
    nock(BLOB_HOST)
      .get(`/blob/${pngHash}`)
      .reply(200, PNG, { 'content-type': 'application/octet-stream' })

    const listing = await read(era, `${BASE_URI}/files`)
    expect(listing.result?.['ttlMs']).toBe(24 * 60 * 60 * 1000)
    expect(listing.result?.['cacheScope']).toBe('public')
    const body = JSON.parse(listing.result?.['contents'][0].text)
    expect(body.files).toEqual([
      {
        path: 'package/index.js',
        size: 22,
        hash: textHash,
        uri: `${BASE_URI}/files/package/index.js`,
      },
      {
        path: 'package/logo.png',
        size: PNG.length,
        hash: pngHash,
        uri: `${BASE_URI}/files/package/logo.png`,
      },
    ])

    const text = await read(era, body.files[0].uri)
    expect(text.result?.['contents']).toEqual([
      {
        uri: body.files[0].uri,
        mimeType: 'text/javascript',
        text: 'module.exports = pad\n',
      },
    ])
    expect(text.result?.['cacheScope']).toBe('public')

    // Percent-encoded path segments address the same file.
    const png = await read(era, `${BASE_URI}/files/package%2Flogo.png`)
    const content = png.result?.['contents'][0]
    expect(content.mimeType).toBe('image/png')
    expect(content.text).toBeUndefined()
    expect(Buffer.from(content.blob, 'base64').equals(PNG)).toBe(true)
  })

  test('answers -32602 for misses and malformed URIs, never empty contents', async () => {
    const missingHash = hashOf('missing')
    mockListing([{ path: 'package/index.js', size: 1, hash: missingHash }])
    nock(API)
      .get(
        `/v0/purl/file-list/${encodeURIComponent('pkg:npm/no-such-pkg@9.9.9')}`,
      )
      .reply(404, { error: 'not found' })
    nock(API)
      .get(`/v0/purl/file-list/${encodeURIComponent('pkg:nosuch/thing@1.0.0')}`)
      .reply(400, { error: 'unsupported purl' })

    for (const uri of [
      `${BASE_URI}/files/package/missing.js`,
      'socket://package/npm/no-such-pkg@9.9.9/files',
      'socket://package/npm/left-pad@^1.0.0/files',
      'socket://package/npm/left-pad@unknown',
      'socket://package/npm/left-pad@latest/files',
      'socket://package/npm/left-pad@next/files',
      'socket://package/npm/left-pad@1.2.3.4/files',
      'socket://package/npm/left-pad@1.2.3-alpha.01/files',
      'socket://package/nosuch/thing@1.0.0/files',
      `${BASE_URI}/files/package/../etc/passwd`,
      `${BASE_URI}/other`,
      `${BASE_URI}/files?evil=1`,
      'socket://package/npm/left-pad',
      'skill://socket/nope/SKILL.md',
      'https://example.com/x',
    ]) {
      const result = await read(era, uri)
      expect(result.result, uri).toBeUndefined()
      expect(result.error?.code, uri).toBe(-32_602)
    }
  })

  test('the HTTP layer rejects a read with no bearer token', async () => {
    // The HTTP layer answers 401 before any MCP handler runs.
    const result: Record<string, unknown> = await read(
      era,
      `${BASE_URI}/files`,
      '',
    )
    expect(result['result']).toBeUndefined()
    expect(result['error']).toBe('invalid_request')
    expect(nock.pendingMocks()).toEqual([])
  })

  test('package_files links its listing and wraps the same reader', async () => {
    const hash = hashOf('abc')
    mockListing([{ path: 'package/index.js', size: 3, hash }], 2)
    nock(BLOB_HOST).get(`/blob/${hash}`).reply(200, 'abc')

    const tool = await callTool(era, 'package_files', {
      depname: 'left-pad',
      version: '1.3.0',
    })
    const [text, link] = tool.result!['content']
    expect(link).toEqual({
      type: 'resource_link',
      uri: `${BASE_URI}/files`,
      name: 'left-pad@1.3.0 files',
      mimeType: 'application/json',
    })
    const resource = await read(era, link.uri)
    const listed = JSON.parse(resource.result?.['contents'][0].text)
    for (const file of listed.files) {
      expect(text.text).toContain(file.hash)
    }

    const contents = await callTool(era, 'package_file_contents', {
      hash,
      path: 'package/index.js',
    })
    expect(contents.result?.['content'][0].text).toBe(
      'package/index.js (3 bytes)\n\nabc',
    )
  })

  test('depscore links each scored package to its report resource', async () => {
    const document = `${JSON.stringify({
      type: 'npm',
      name: 'left-pad',
      version: '1.3.0',
      score: { overall: 0.8, supplyChain: 0.9 },
    })}\n`
    nock(API)
      .post('/v0/purl')
      .query(true)
      .times(2)
      .reply(200, document, { 'content-type': 'application/x-ndjson' })

    const tool = await callTool(era, 'depscore', {
      packages: [{ depname: 'left-pad', version: '1.3.0' }],
    })
    const [text, link] = tool.result!['content']
    expect(link).toEqual({
      type: 'resource_link',
      uri: BASE_URI,
      name: 'left-pad@1.3.0',
      mimeType: 'text/plain',
    })
    const report = await read(era, link.uri)
    expect(report.result?.['contents'][0]).toEqual({
      uri: BASE_URI,
      mimeType: 'text/plain',
      text: text.text,
    })
    expect(report.result?.['ttlMs']).toBe(60 * 60 * 1000)
    // Alerts follow the caller's organization policy: never a shared cache.
    expect(report.result?.['cacheScope']).toBe('private')
  })

  test('a report read never answers with another version', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        `${JSON.stringify({
          type: 'npm',
          name: 'left-pad',
          version: '2.0.0',
          score: { overall: 0.8, supplyChain: 0.9 },
        })}\n`,
        { 'content-type': 'application/x-ndjson' },
      )

    const report = await read(era, BASE_URI)
    expect(report.result).toBeUndefined()
    expect(report.error?.code).toBe(-32_602)
  })

  test('a report read rejects another version even under the echoed purl', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        `${JSON.stringify({
          inputPurl: PURL,
          type: 'npm',
          name: 'left-pad',
          version: '2.0.0',
          score: { overall: 0.8, supplyChain: 0.9 },
        })}\n`,
        { 'content-type': 'application/x-ndjson' },
      )

    const report = await read(era, BASE_URI)
    expect(report.error?.code).toBe(-32_602)
  })

  test('a report read rejects another package under the echoed purl', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        `${JSON.stringify({
          inputPurl: PURL,
          type: 'npm',
          name: 'is-number',
          version: '1.3.0',
          score: { overall: 0.8, supplyChain: 0.9 },
        })}\n`,
        { 'content-type': 'application/x-ndjson' },
      )

    const report = await read(era, BASE_URI)
    expect(report.error?.code).toBe(-32_602)
  })

  test('package_files links no dist-tag, which the reader would reject', async () => {
    nock(API)
      .get(
        `/v0/purl/file-list/${encodeURIComponent('pkg:npm/left-pad@latest')}`,
      )
      .reply(200, {
        files: [
          { path: 'index.js', size: 1, hash: hashOf('missing'), type: 'file' },
        ],
      })

    const tool = await callTool(era, 'package_files', {
      depname: 'left-pad',
      version: 'latest',
    })
    expect(tool.result!['content']).toHaveLength(1)
  })

  test('a report read the token is denied answers -32600, as a file read does', async () => {
    nock(API).post('/v0/purl').query(true).reply(401, 'expired')

    const report = await read(era, BASE_URI)
    expect(report.result).toBeUndefined()
    expect(report.error?.code).toBe(-32_600)
  })
})

test('a stdio server with no local token refuses package reads', async () => {
  setStaticApiKey('')
  const server = createConfiguredServer(undefined, 'stdio')
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(clientTransport)
  await expect(
    client.readResource({ uri: `${BASE_URI}/files` }),
  ).rejects.toThrow(/Authentication is required/)
  expect(nock.pendingMocks()).toEqual([])
  await client.close()
})
