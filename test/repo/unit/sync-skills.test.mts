import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { gitEnv, syncSkills } from '../../../scripts/repo/sync-skills.mts'

const SKILL = 'skills/socket-firewall/SKILL.md'
const LOCK = {
  repository: 'https://github.com/SocketDev/sauce',
  ref: 'a'.repeat(40),
}

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true })
  }
})

function makeDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sync-skills-'))
  tempDirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    writeFileSync(path.join(dir, name), text)
  }
  return dir
}

function makeRepo(files: Record<string, string> = {}): string {
  return makeDir({ 'skills.lock': JSON.stringify(LOCK), ...files })
}

test('copies the skill byte for byte and leaves other skills/ files alone', () => {
  const source = makeDir({ [SKILL]: '---\nname: socket-firewall\n---\r\n' })
  const repo = makeRepo({ 'skills/local/generated.json': '{}' })

  expect(syncSkills(repo, { check: true, source })).toBe(false)
  expect(syncSkills(repo, { source })).toBe(true)
  expect(readFileSync(path.join(repo, SKILL), 'utf8')).toBe(
    '---\nname: socket-firewall\n---\r\n',
  )
  expect(
    readFileSync(path.join(repo, 'skills/local/generated.json'), 'utf8'),
  ).toBe('{}')
  expect(syncSkills(repo, { check: true, source })).toBe(true)
})

test('replaces a directory or file standing where the skill goes', () => {
  const source = makeDir({ [SKILL]: 'skill' })
  const dirInTheWay = makeRepo({ [`${SKILL}/stray`]: 'x' })
  const fileInTheWay = makeRepo({ 'skills/socket-firewall': 'x' })
  const skillsIsAFile = makeRepo({ skills: 'x' })

  for (const repo of [dirInTheWay, fileInTheWay, skillsIsAFile]) {
    expect(syncSkills(repo, { check: true, source })).toBe(false)
    syncSkills(repo, { source })
    expect(readFileSync(path.join(repo, SKILL), 'utf8')).toBe('skill')
  }
})

test('replaces a linked directory without touching what it points to', () => {
  const source = makeDir({ [SKILL]: 'skill' })
  const elsewhere = makeDir({ 'SKILL.md': 'keep me' })
  const repo = makeRepo()
  mkdirSync(path.join(repo, 'skills'))
  symlinkSync(elsewhere, path.join(repo, 'skills/socket-firewall'), 'junction')

  syncSkills(repo, { source })
  expect(readFileSync(path.join(repo, SKILL), 'utf8')).toBe('skill')
  expect(readFileSync(path.join(elsewhere, 'SKILL.md'), 'utf8')).toBe('keep me')
})

test('fails when the source has no skill, even if the repo has none either', () => {
  const source = makeDir()
  const repo = makeRepo()

  expect(() => syncSkills(repo, { check: true, source })).toThrow(
    /No skills\/socket-firewall\/SKILL\.md file in the source/,
  )
  expect(() => syncSkills(repo, { source })).toThrow(/in the source/)
})

test('child git gets no repository context from a hook', () => {
  expect(
    gitEnv({
      GIT_DIR: '/repo/.git',
      GIT_WORK_TREE: '/repo',
      GIT_INDEX_FILE: '/repo/.git/index',
      PATH: '/bin',
    }),
  ).toEqual({ PATH: '/bin' })
})

test('rejects a lock or --ref that is not a full commit sha', () => {
  const source = makeDir({ [SKILL]: 'skill' })
  const repo = makeDir({
    'skills.lock': JSON.stringify({ ...LOCK, ref: 'main' }),
  })

  expect(() => syncSkills(repo, { source })).toThrow(/40-character/)
  expect(() => syncSkills(makeRepo(), { source, ref: 'da849f5' })).toThrow(
    /--ref must be a full 40-character/,
  )
})
