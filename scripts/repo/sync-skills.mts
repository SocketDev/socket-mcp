#!/usr/bin/env node
/**
 * @file Sync the skills socket-mcp serves from SocketDev/sauce, the home of the
 *   skills, at the commit pinned in skills.lock. The server reads skills/ in
 *   this repository (the build inlines it), so the copy is committed; this
 *   script is the only thing that writes it. Only the files in SYNCED_FILES
 *   are copied, so nothing else under skills/ is touched or compared.
 *   Node scripts/repo/sync-skills.mts [--check] [--ref <sha>] [--source <dir>]
 *   --check Fail when a synced file differs from the pinned commit; write
 *   nothing. --ref <sha> Sync a different commit and record it in skills.lock.
 *   --source Read skills/ from a local sauce checkout's working tree instead of
 *   fetching the pinned commit.
 */

import { spawnSync } from 'node:child_process'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { isMainModule, runMain } from '../cli.mts'
import type { ScriptMeta } from '../cli.mts'
import { REPO_ROOT } from '../paths.mts'

export const LOCK_FILE = 'skills.lock'
export const SKILLS_DIR = 'skills'

/**
 * Files under skills/ synced from sauce, as paths relative to skills/.
 */
export const SYNCED_FILES: readonly string[] = ['socket-firewall/SKILL.md']

const SHA_RE = /^[0-9a-f]{40}$/

export interface SkillsLock {
  repository: string
  ref: string
}

export function readLock(root: string): SkillsLock {
  let text: string
  try {
    text = readFileSync(path.join(root, LOCK_FILE), 'utf8')
  } catch {
    throw new Error(`Missing ${LOCK_FILE}`)
  }
  const lock = JSON.parse(text) as Partial<SkillsLock>
  if (typeof lock.repository !== 'string' || !lock.repository) {
    throw new Error(`${LOCK_FILE} must name a "repository"`)
  }
  if (typeof lock.ref !== 'string' || !SHA_RE.test(lock.ref)) {
    throw new Error(`${LOCK_FILE} "ref" must be a full 40-character commit sha`)
  }
  return { repository: lock.repository, ref: lock.ref }
}

export function writeLock(root: string, lock: SkillsLock): void {
  writeFileSync(
    path.join(root, LOCK_FILE),
    `${JSON.stringify(lock, null, 2)}\n`,
  )
}

/**
 * The environment for a child git, without the GIT_* variables a git hook
 * exports (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...), so the child works in
 * its own directory and never in the repository running the hook.
 */
export function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('GIT_')),
  )
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: gitEnv(process.env),
  })
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`,
    )
  }
  return result.stdout.trim()
}

/**
 * Fetches `ref` of `repository` into a throwaway directory and returns the
 * path of its skills/ tree along with the directory to remove afterwards.
 */
export function fetchSkills(
  repository: string,
  ref: string,
): { skills: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sync-skills-'))
  const cleanup = () => rmSync(dir, { force: true, recursive: true })
  try {
    git(dir, ['init', '-q'])
    git(dir, ['fetch', '-q', '--depth', '1', repository, ref])
    git(dir, ['checkout', '-q', 'FETCH_HEAD'])
    const head = git(dir, ['rev-parse', 'HEAD'])
    if (head !== ref) {
      throw new Error(`Fetched ${head} instead of the pinned ${ref}`)
    }
  } catch (error) {
    cleanup()
    throw error
  }
  return { skills: path.join(dir, SKILLS_DIR), cleanup }
}

/**
 * The bytes of a regular file, or undefined when the path is missing, is a
 * directory or symlink, or runs through a file or a link loop where a
 * directory should be.
 */
function readRegularFile(file: string): Buffer | undefined {
  try {
    return lstatSync(file).isFile() ? readFileSync(file) : undefined
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
      return undefined
    }
    throw error
  }
}

/**
 * Reads every synced file from the source skills/ directory. A missing one is
 * an error, so an empty or wrong source never counts as a match.
 */
function readSource(from: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  for (const name of SYNCED_FILES) {
    const bytes = readRegularFile(path.join(from, name))
    if (bytes === undefined) {
      throw new Error(`No ${SKILLS_DIR}/${name} file in the source: ${from}`)
    }
    files.set(name, bytes)
  }
  return files
}

/**
 * Removes whatever is in the way of writing `file`. Walks down from root/skills
 * and removes each path that should be a directory but is a file or a link
 * (only the link, never what it points to), then removes `file` itself.
 */
function clearPath(root: string, file: string): void {
  const dirs = path.relative(root, path.dirname(file)).split(path.sep)
  let dir = root
  for (const part of dirs) {
    dir = path.join(dir, part)
    try {
      if (!lstatSync(dir).isDirectory()) {
        // recursive removes a link (or Windows junction) without following it.
        rmSync(dir, { force: true, recursive: true })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return
      }
      throw error
    }
  }
  rmSync(file, { force: true, recursive: true })
}

/**
 * Writes each synced file of `from` into root/skills, byte for byte.
 */
export function copySkills(from: string, root: string): void {
  const target = path.join(root, SKILLS_DIR)
  for (const [name, bytes] of readSource(from)) {
    const file = path.join(target, name)
    if (readRegularFile(file)?.equals(bytes)) {
      continue
    }
    clearPath(root, file)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, bytes)
  }
}

/**
 * Whether every synced file in root/skills matches `from` byte for byte.
 */
export function skillsMatch(from: string, root: string): boolean {
  const target = path.join(root, SKILLS_DIR)
  for (const [name, bytes] of readSource(from)) {
    if (!readRegularFile(path.join(target, name))?.equals(bytes)) {
      return false
    }
  }
  return true
}

export interface SyncOptions {
  check?: boolean | undefined
  ref?: string | undefined
  source?: string | undefined
}

/**
 * Returns false when --check finds a synced file out of date.
 */
export function syncSkills(root: string, options: SyncOptions = {}): boolean {
  const { check = false, ref, source } = options
  const lock = readLock(root)
  if (ref !== undefined && !SHA_RE.test(ref)) {
    throw new Error('--ref must be a full 40-character commit sha')
  }
  const wanted: SkillsLock = {
    repository: lock.repository,
    ref: ref ?? lock.ref,
  }
  let from: string
  let cleanup = () => {}
  if (source === undefined) {
    ;({ skills: from, cleanup } = fetchSkills(wanted.repository, wanted.ref))
  } else {
    from = path.join(path.resolve(source), SKILLS_DIR)
  }
  try {
    if (check) {
      return skillsMatch(from, root)
    }
    copySkills(from, root)
    if (wanted.ref !== lock.ref) {
      writeLock(root, wanted)
    }
    return true
  } finally {
    cleanup()
  }
}

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  if (index === -1) {
    return undefined
  }
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${name} needs a value`)
  }
  return value
}

function main(): void {
  const args = process.argv.slice(2)
  const check = args.includes('--check')
  const source = flag(args, '--source')
  const ok = syncSkills(REPO_ROOT, { check, ref: flag(args, '--ref'), source })
  if (!ok) {
    process.stderr.write(
      `skills/ is out of date with ${LOCK_FILE}. Run: pnpm run skills:sync\n`,
    )
    process.exitCode = 1
    return
  }
  const from = source === undefined ? 'the pinned commit' : source
  process.stdout.write(
    check ? `skills/ matches ${from}.\n` : `Synced skills/ from ${from}.\n`,
  )
}

const SCRIPT_META: ScriptMeta = {
  describe: 'syncs skills/ from SocketDev/sauce at the pinned commit',
  help: 'Usage: node scripts/repo/sync-skills.mts [--check] [--ref <sha>] [--source <dir>]',
}

if (isMainModule(import.meta.url)) {
  runMain(main, SCRIPT_META)
}
