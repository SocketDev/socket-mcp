/**
 * @file The `resources` capability: skill files (`skill://`) and package
 *   resources (`socket://package/`). `resources/list` lists the skill files;
 *   package resources are addressed through `resources/templates/list`. A read
 *   of an unknown or malformed URI answers -32602 on every protocol revision.
 */
import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
} from '@modelcontextprotocol/server'
import type { Server } from '@modelcontextprotocol/server'

import {
  PACKAGE_RESOURCE_TEMPLATES,
  parsePackageResourceUri,
  readPackageResource,
} from './package-resources.mts'
import { AUTH_REQUIRED_MSG, resolveAuthToken } from './server.mts'
import {
  isSkillUri,
  listSkillResources,
  readSkillResource,
  SKILL_RESOURCE_CACHE,
} from './skills.mts'

// The template set only changes when socket-mcp ships.
const TEMPLATES_CACHE = { ttlMs: 60 * 60 * 1000, cacheScope: 'public' as const }

export function registerResourceHandlers(
  server: Server,
  options: { userAgent?: string | undefined },
): void {
  server.registerCapabilities({ resources: { listChanged: false } })

  server.setRequestHandler('resources/list', () => ({
    resources: listSkillResources(),
    ...SKILL_RESOURCE_CACHE,
  }))

  server.setRequestHandler('resources/templates/list', () => ({
    resourceTemplates: PACKAGE_RESOURCE_TEMPLATES,
    ...TEMPLATES_CACHE,
  }))

  server.setRequestHandler('resources/read', async (request, ctx) => {
    const { uri } = request.params
    if (isSkillUri(uri)) {
      return readSkillResource(uri)
    }
    const ref = parsePackageResourceUri(uri)
    if (!ref) {
      throw new ResourceNotFoundError(uri, `Unknown resource: ${uri}`)
    }
    // Package resources need the caller's own token, exactly like the tools:
    // the deploy operator's shared key never answers an anonymous caller.
    const accessToken = resolveAuthToken(ctx.http?.authInfo?.token)
    if (!accessToken) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        AUTH_REQUIRED_MSG,
      )
    }
    return readPackageResource(uri, ref, {
      accessToken,
      userAgent: options.userAgent,
    })
  })
}
