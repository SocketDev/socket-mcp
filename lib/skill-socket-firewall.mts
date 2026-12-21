/**
 * @file The socket-firewall skill, synced byte for byte from SocketDev/sauce
 *   into `skills/` by `pnpm run skills:sync` (pinned in `skills.lock`). The
 *   rolldown build replaces this module with the file's text, so
 *   `dist/index.cjs` needs no file at runtime.
 */
import { readFileSync } from 'node:fs'

export const SOCKET_FIREWALL_SKILL = readFileSync(
  new URL('../skills/socket-firewall/SKILL.md', import.meta.url),
  'utf8',
)
