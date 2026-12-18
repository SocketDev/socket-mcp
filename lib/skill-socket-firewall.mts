/**
 * @file The socket-firewall skill, read verbatim from the SocketDev/sauce
 *   submodule at `vendor/sauce`. The rolldown build replaces this module with
 *   the file's text, so `dist/index.cjs` needs no file at runtime.
 */
import { readFileSync } from 'node:fs'

export const SOCKET_FIREWALL_SKILL = readFileSync(
  new URL('../vendor/sauce/skills/socket-firewall/SKILL.md', import.meta.url),
  'utf8',
)
