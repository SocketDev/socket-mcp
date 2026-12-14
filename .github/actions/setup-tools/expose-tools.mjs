import { appendFileSync, realpathSync } from 'node:fs'
import { EOL } from 'node:os'
import { join } from 'node:path'

const bin = realpathSync(join(import.meta.dirname, 'node_modules', '.bin'))
if (/[\r\n]/.test(bin)) throw new Error('Invalid tool bin path')
appendFileSync(process.env.GITHUB_PATH, bin + EOL)
