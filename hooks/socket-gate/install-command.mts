/**
 * @file Reads the registry packages a shell command installs. The command is
 *   split into words the way a POSIX shell quotes them, and into the
 *   commands joined by `;`, `&&`, `||`, `|`, `&` and newlines. Every package
 *   argument of every install command is returned, with the exact version it
 *   pins. An argument that names no registry package (a path, a URL, a git
 *   source) is skipped. An argument the shell expands (`$…`, backticks) is
 *   returned as unreadable: its package name is not known until it runs.
 */

export type Ecosystem = 'npm' | 'pypi' | 'cargo' | 'gem' | 'golang' | 'nuget'

export interface InstallPackage {
  ecosystem: Ecosystem
  name: string
  // Undefined when the command pins no exact version.
  version: string | undefined
}

export interface InstallCommandPackages {
  packages: InstallPackage[]
  unreadable: string[]
}

interface InstallTool {
  ecosystem: Ecosystem
  tool: RegExp
  // Each entry is one subcommand spelling. An empty word matches any
  // positional word (the project in `dotnet add <project> package`).
  subcommands: ReadonlyArray<readonly string[]>
  // Flags that take the next word as their value, so that word is not read
  // as a package.
  valueFlags: ReadonlySet<string>
  // Flags whose value is the version every package in the command installs.
  versionFlags?: ReadonlySet<string> | undefined
}

const NPM_EXACT_VERSION =
  /^[=v]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/
const GO_EXACT_VERSION =
  /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+incompatible)?$/
const GEM_EXACT_VERSION = /^\d+(?:\.[0-9A-Za-z]+)*$/
const NUGET_EXACT_VERSION = /^\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?$/
const PYPI_REQUIREMENT =
  /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*(.*)$/
const PYPI_EXACT_VERSION = /^===?\s*([^\s,*]+)$/
const SHELL_EXPANSION = /[$`]/
const CRATE_NAME = /^[A-Za-z0-9_-]+$/
const GEM_NAME = /^[A-Za-z0-9._-]+$/
const NUGET_NAME = /^[A-Za-z0-9_.-]+$/
const GO_MODULE = /^[A-Za-z0-9.-]+(?:\/[A-Za-z0-9._~-]+)*$/
const ARCHIVE_SUFFIX = /\.(?:crate|gem|nupkg|tar|tar\.gz|tgz|whl|zip)$/i
const SOURCE_PREFIX =
  /^(?:[./~]|[A-Za-z]:[\\/]|[a-z][a-z0-9+.-]*:\/\/|(?:bitbucket|file|gist|git|git\+[a-z]+|github|gitlab|link|portal|workspace):|git@)/i

const NPM_VALUE_FLAGS =
  '--before --cache --cpu --include --install-strategy --libc --loglevel --omit --os --registry --save-prefix --tag --userconfig'

const PIP_VALUE_FLAGS =
  '--abi --cache-dir --cert --client-cert --config-settings --constraint --default-index --editable --exists-action --extra-index-url --find-links --global-option --group --implementation --index --index-url --log --no-binary --only-binary --platform --prefix --progress-bar --proxy --python --python-version --requirement --retries --root --src --target --timeout --trusted-host --upgrade-strategy -C -c -e -f -i -p -r -t'

function flagSet(flags: string): ReadonlySet<string> {
  return new Set(flags.split(' '))
}

const INSTALL_TOOLS: readonly InstallTool[] = [
  {
    ecosystem: 'npm',
    tool: /^npm$/,
    subcommands: [['install'], ['i'], ['add'], ['in'], ['isntall']],
    valueFlags: flagSet(`${NPM_VALUE_FLAGS} --prefix --workspace -C -w`),
  },
  {
    ecosystem: 'npm',
    tool: /^yarn$/,
    subcommands: [['add'], ['global', 'add']],
    valueFlags: flagSet(
      '--cache-folder --cwd --modules-folder --mutex --network-concurrency --network-timeout --registry',
    ),
  },
  {
    ecosystem: 'npm',
    tool: /^pnpm$/,
    subcommands: [['add'], ['install'], ['i']],
    valueFlags: flagSet(
      '--dir --filter --loglevel --node-linker --registry --reporter --store-dir --virtual-store-dir -C -F',
    ),
  },
  {
    ecosystem: 'npm',
    tool: /^bun$/,
    subcommands: [['add'], ['install'], ['i'], ['a']],
    valueFlags: flagSet(
      '--backend --ca --cache-dir --cafile --concurrent-scripts --config --cwd --network-concurrency --registry -c',
    ),
  },
  {
    ecosystem: 'pypi',
    tool: /^pip(?:\d+(?:\.\d+)*)?$/,
    subcommands: [['install']],
    valueFlags: flagSet(PIP_VALUE_FLAGS),
  },
  {
    ecosystem: 'pypi',
    tool: /^uv$/,
    subcommands: [['add'], ['pip', 'install']],
    valueFlags: flagSet(
      `${PIP_VALUE_FLAGS} --bounds --branch --config-file --constraints --directory --extra --marker --optional --package --project --requirements --rev --script --tag -m`,
    ),
  },
  {
    ecosystem: 'pypi',
    tool: /^poetry$/,
    subcommands: [['add']],
    valueFlags: flagSet(
      '--directory --extras --group --markers --platform --project --python --source -C -E -G -P',
    ),
  },
  {
    ecosystem: 'pypi',
    tool: /^pipenv$/,
    subcommands: [['install']],
    valueFlags: flagSet(
      '--categories --extra-pip-args --index --pypi-mirror --python --requirements -r',
    ),
  },
  {
    ecosystem: 'cargo',
    tool: /^cargo$/,
    subcommands: [['add'], ['install']],
    valueFlags: flagSet(
      '--bin --branch --color --config --example --features --git --index --jobs --manifest-path --package --path --profile --registry --rename --rev --root --tag --target --target-dir -F -Z -j -p',
    ),
    versionFlags: flagSet('--version --vers'),
  },
  {
    ecosystem: 'gem',
    tool: /^gem$/,
    subcommands: [['install'], ['i']],
    valueFlags: flagSet(
      '--bindir --build-root --file --install-dir --platform --source --trust-policy -P -g -i -n -s',
    ),
    versionFlags: flagSet('--version -v'),
  },
  {
    ecosystem: 'gem',
    tool: /^bundler?$/,
    subcommands: [['add']],
    valueFlags: flagSet(
      '--branch --git --github --glob --group --path --ref --require --source -g -r -s',
    ),
    versionFlags: flagSet('--version -v'),
  },
  {
    ecosystem: 'golang',
    tool: /^go$/,
    subcommands: [['get'], ['install']],
    valueFlags: flagSet(
      '-C -asmflags -buildmode -compiler -gcflags -installsuffix -ldflags -mod -modfile -o -overlay -p -pgo -pkgdir -tags -toolexec',
    ),
  },
  {
    ecosystem: 'nuget',
    tool: /^dotnet$/,
    subcommands: [
      ['add', 'package'],
      ['add', '', 'package'],
    ],
    valueFlags: flagSet('--framework --package-directory --source -f -s'),
    versionFlags: flagSet('--version -v'),
  },
  {
    ecosystem: 'nuget',
    tool: /^nuget$/,
    subcommands: [['install']],
    valueFlags: flagSet(
      '-configfile -dependencyversion -fallbacksource -framework -o -outputdirectory -packagesavemode -solutiondirectory -source -verbosity',
    ),
    versionFlags: flagSet('-version'),
  },
]

// Split `command` into commands, and each command into words, with shell
// quoting removed. Redirections and their targets are dropped. Expansions
// (`$…`, backticks) stay in the word so the caller can tell it cannot be read.
export function splitShellCommands(command: string): string[][] {
  const commands: string[][] = [[]]
  let word = ''
  let inWord = false
  let skipNextWord = false
  let quote: '"' | "'" | undefined
  function endWord(): void {
    if (inWord) {
      if (skipNextWord) {
        skipNextWord = false
      } else {
        commands.at(-1)!.push(word)
      }
    }
    word = ''
    inWord = false
  }
  function endCommand(): void {
    endWord()
    if (commands.at(-1)!.length) {
      commands.push([])
    }
  }
  for (let i = 0, { length } = command; i < length; i += 1) {
    const char = command[i]!
    if (quote === "'") {
      if (char === "'") {
        quote = undefined
      } else {
        word += char
      }
      continue
    }
    if (quote === '"') {
      if (char === '"') {
        quote = undefined
      } else if (char === '\\' && '"\\$`'.includes(command[i + 1] ?? '')) {
        word += command[i + 1]
        i += 1
      } else {
        word += char
      }
      continue
    }
    if (char === '#' && !inWord) {
      const nextLine = command.indexOf('\n', i)
      if (nextLine === -1) break
      i = nextLine
      endCommand()
    } else if (char === "'" || char === '"') {
      quote = char
      inWord = true
    } else if (char === '\\') {
      const next = command[i + 1]
      if (next !== undefined && next !== '\n') {
        word += next
        inWord = true
      }
      i += 1
    } else if (char === '>' || char === '<') {
      if (/^\d+$/.test(word)) {
        word = ''
        inWord = false
      }
      endWord()
      while (command[i + 1] === '>' || command[i + 1] === '&') {
        i += 1
      }
      skipNextWord = true
    } else if (char === '&' && command[i + 1] === '>') {
      endWord()
      i += 1
      while (command[i + 1] === '>') {
        i += 1
      }
      skipNextWord = true
    } else if (
      char === '\n' ||
      char === ';' ||
      char === '&' ||
      char === '|' ||
      char === '(' ||
      char === ')'
    ) {
      endCommand()
    } else if (/\s/.test(char)) {
      endWord()
    } else {
      word += char
      inWord = true
    }
  }
  endWord()
  return commands.filter(words => words.length)
}

function isFlagWord(word: string): boolean {
  return word.length > 1 && word.startsWith('-')
}

function commandName(word: string): string {
  return word
    .slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1)
    .toLowerCase()
    .replace(/\.(?:cmd|exe)$/, '')
}

// The index just past the install subcommand that follows `start`, or -1.
// Cargo can select a toolchain before its flags and subcommand.
function findSubcommandEnd(
  words: readonly string[],
  start: number,
  tool: InstallTool,
): number {
  const first =
    tool.ecosystem === 'cargo' && words[start]?.startsWith('+')
      ? start + 1
      : start
  for (let i = first, { length } = words; i < length; i += 1) {
    const word = words[i]!
    for (const subcommand of tool.subcommands) {
      let end = i
      for (const expected of subcommand) {
        const actual = words[end]
        if (
          actual === undefined ||
          (expected === ''
            ? isFlagWord(actual)
            : actual.toLowerCase() !== expected)
        ) {
          end = -1
          break
        }
        end += 1
      }
      if (end !== -1) {
        return end
      }
    }
    if (!isFlagWord(word) && !(i > first && isFlagWord(words[i - 1]!))) {
      return -1
    }
  }
  return -1
}

function isSourceSpec(spec: string): boolean {
  return SOURCE_PREFIX.test(spec) || ARCHIVE_SUFFIX.test(spec)
}

function exactVersion(
  version: string | undefined,
  pattern: RegExp,
): string | undefined {
  const match = version === undefined ? undefined : pattern.exec(version)
  return match ? (match[1] ?? match[0]) : undefined
}

function readNpmSpec(
  spec: string,
): Omit<InstallPackage, 'ecosystem'> | undefined {
  const at = spec.indexOf('@', 1)
  const name = at === -1 ? spec : spec.slice(0, at)
  const range = at === -1 ? '' : spec.slice(at + 1)
  if (range.startsWith('npm:')) {
    return readNpmSpec(range.slice(4))
  }
  const scoped = name.startsWith('@')
  if (
    !name ||
    (scoped ? name.split('/').length !== 2 : name.includes('/')) ||
    isSourceSpec(range)
  ) {
    return undefined
  }
  return { name, version: exactVersion(range, NPM_EXACT_VERSION) }
}

function readPypiSpec(
  spec: string,
): Omit<InstallPackage, 'ecosystem'> | undefined {
  const requirement = spec.split(';')[0]!.trim()
  const match = PYPI_REQUIREMENT.exec(requirement)
  if (!match || match[2]!.startsWith('@')) {
    return undefined
  }
  return {
    name: match[1]!,
    version: exactVersion(match[2]!.trim(), PYPI_EXACT_VERSION),
  }
}

function readSeparatedSpec(
  spec: string,
  separator: string,
  name: RegExp,
  version: RegExp,
  flagVersion: string | undefined,
): Omit<InstallPackage, 'ecosystem'> | undefined {
  const at = spec.indexOf(separator)
  const packageName = at === -1 ? spec : spec.slice(0, at)
  if (!name.test(packageName)) {
    return undefined
  }
  const pinned = at === -1 ? flagVersion : spec.slice(at + 1)
  return {
    name: packageName,
    version: exactVersion(pinned?.replace(/^=\s*/, ''), version),
  }
}

function readInstallSpec(
  ecosystem: Ecosystem,
  spec: string,
  flagVersion: string | undefined,
): Omit<InstallPackage, 'ecosystem'> | undefined {
  if (isSourceSpec(spec)) {
    return undefined
  }
  switch (ecosystem) {
    case 'npm':
      return readNpmSpec(spec)
    case 'pypi':
      return readPypiSpec(spec)
    case 'cargo':
      return readSeparatedSpec(
        spec,
        '@',
        CRATE_NAME,
        NPM_EXACT_VERSION,
        flagVersion,
      )
    case 'gem':
      return readSeparatedSpec(
        spec,
        ':',
        GEM_NAME,
        GEM_EXACT_VERSION,
        flagVersion,
      )
    case 'golang':
      return readSeparatedSpec(
        spec,
        '@',
        GO_MODULE,
        GO_EXACT_VERSION,
        undefined,
      )
    case 'nuget':
      return readSeparatedSpec(
        spec,
        '\0',
        NUGET_NAME,
        NUGET_EXACT_VERSION,
        flagVersion,
      )
  }
}

function readInstallArguments(
  words: readonly string[],
  tool: InstallTool,
  found: InstallCommandPackages,
): void {
  const specs: string[] = []
  let flagVersion: string | undefined
  let optionsEnded = false
  for (let i = 0, { length } = words; i < length; i += 1) {
    const word = words[i]!
    if (!optionsEnded && word === '--') {
      optionsEnded = true
      continue
    }
    if (optionsEnded || !isFlagWord(word)) {
      specs.push(word)
      continue
    }
    const equals = word.indexOf('=')
    const flag =
      tool.ecosystem === 'nuget'
        ? (equals === -1 ? word : word.slice(0, equals)).toLowerCase()
        : equals === -1
          ? word
          : word.slice(0, equals)
    const takesVersion = tool.versionFlags?.has(flag) ?? false
    let value: string | undefined
    if (equals !== -1) {
      value = word.slice(equals + 1)
    } else if (takesVersion || tool.valueFlags.has(flag)) {
      value = words[i + 1]
      i += 1
    }
    if (takesVersion) {
      flagVersion = value
    }
  }
  for (const spec of specs) {
    if (SHELL_EXPANSION.test(spec)) {
      found.unreadable.push(spec)
      continue
    }
    const target = readInstallSpec(tool.ecosystem, spec, flagVersion)
    if (target) {
      found.packages.push({ ecosystem: tool.ecosystem, ...target })
    }
  }
}

export function readInstallCommand(command: string): InstallCommandPackages {
  const found: InstallCommandPackages = { packages: [], unreadable: [] }
  for (const words of splitShellCommands(command)) {
    commandSearch: for (let i = 0, { length } = words; i < length; i += 1) {
      const name = commandName(words[i]!)
      for (const tool of INSTALL_TOOLS) {
        if (!tool.tool.test(name)) {
          continue
        }
        const end = findSubcommandEnd(words, i + 1, tool)
        if (end !== -1) {
          readInstallArguments(words.slice(end), tool, found)
          break commandSearch
        }
      }
    }
  }
  const seen = new Set<string>()
  found.packages = found.packages.filter(target => {
    const key = `${target.ecosystem}\0${target.name}\0${target.version ?? ''}`
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })
  return found
}
