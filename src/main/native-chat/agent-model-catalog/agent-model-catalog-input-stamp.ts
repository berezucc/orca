import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, resolve, win32 } from 'node:path'
import { parseWindowsCmdShim } from '@orca/process-host/windows-cmd-shim-resolution'
import { BoundedMap } from '../../../shared/collections/bounded-map'
import {
  openLocalRegularFile,
  readLocalFileBounded
} from '../../filesystem/local-file-io/local-regular-file-read'
import { isRunnableCommandAsync } from '../../../shared/shell/command-resolution/cli-fs-reads'
import {
  getExecutableNames,
  normalizePathEntry
} from '../../../shared/shell/command-resolution/node-cli-command-resolution'
import { agentModelCatalogScriptEntry } from './agent-model-catalog-script-entry'

// Config files are small; anything larger keeps the cheaper file-identity stamp.
export const MAX_HASHED_CONFIG_BYTES = 1024 * 1024
const MAX_CMD_SHIM_BYTES = 64 * 1024
const CATALOG_ENV =
  /^(OPENAI|CODEX|ANTHROPIC|CLAUDE|OPENCODE|PI|GROK|XAI|GEMINI|GOOGLE|AWS|AZURE|ANTIGRAVITY|AGY)_|_(API_KEY|AUTH_TOKEN|ACCESS_TOKEN|BASE_URL|ENDPOINT)$/i

type FileIdentity = [string, number, number, number]
const cmdShimTargetCache = new BoundedMap<string, string | null>({ maxEntries: 64 })

async function fileIdentity(path: string): Promise<FileIdentity | null> {
  try {
    const target = await realpath(path)
    const info = await stat(target)
    return [target, info.ino, info.size, info.mtimeMs]
  } catch {
    return null
  }
}

/** Follow npm/pnpm `.cmd` shims so Windows upgrades change the stamp even when the shim itself is unchanged. */
async function resolveCmdShimTarget(executableId: FileIdentity): Promise<string | null> {
  const file = executableId[0]
  if (!/\.cmd$/i.test(file)) {
    return null
  }
  const cacheKey = JSON.stringify(executableId)
  if (cmdShimTargetCache.has(cacheKey)) {
    return cmdShimTargetCache.get(cacheKey) ?? null
  }
  const opened = await openLocalRegularFile(file).catch(() => null)
  if (!opened) {
    return null
  }
  try {
    const raw =
      opened.stats.size <= MAX_CMD_SHIM_BYTES
        ? (
            await readLocalFileBounded(opened.handle, MAX_CMD_SHIM_BYTES, opened.stats.size)
          ).toString('utf8')
        : null
    const shim = raw ? parseWindowsCmdShim(raw) : null
    const rel = shim ? (shim.kind === 'node' ? shim.script : shim.target) : null
    const resolved = rel
      ? process.platform === 'win32' || /^[a-z]:[\\/]/i.test(file)
        ? win32.resolve(win32.dirname(file), rel)
        : resolve(dirname(file), rel.replaceAll('\\', '/'))
      : null
    cmdShimTargetCache.set(cacheKey, resolved)
    return resolved
  } catch {
    return null
  } finally {
    await opened.handle.close().catch(() => undefined)
  }
}

/** Locate the enclosing npm package.json so upgrades that leave a static JS launcher unchanged still change the stamp. */
function npmPackageJsonFor(filePath: string): string | null {
  const match = /^(.*\/node_modules\/(?:@[^/]+\/[^/]+|[^/]+))\//i.exec(
    filePath.replaceAll('\\', '/')
  )
  return match?.[1] ? join(filePath.slice(0, match[1].length), 'package.json') : null
}

type CommandStampInput = {
  command: string
  prefixArgs?: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

async function resolveCommandPaths(
  input: CommandStampInput
): Promise<{ executable: string; script: string | undefined }> {
  const pathEnv = input.env.PATH ?? input.env.Path ?? ''
  let executable = resolve(input.cwd, input.command)
  if (!isAbsolute(input.command) && !/[\\/]/.test(input.command)) {
    search: for (const entry of pathEnv.split(delimiter)) {
      const directory = normalizePathEntry(process.platform, entry)
      for (const name of getExecutableNames(process.platform, input.command)) {
        const candidate = resolve(input.cwd, directory, name)
        if (await isRunnableCommandAsync(process.platform, candidate)) {
          executable = candidate
          break search
        }
      }
    }
  }
  const interpreter = basename(input.command)
    .replace(/\.exe$/i, '')
    .toLowerCase()
  const operand = agentModelCatalogScriptEntry(interpreter, input.prefixArgs ?? [])
  return { executable, script: operand ? resolve(input.cwd, operand) : undefined }
}

async function resolveTargetIdentities(
  executableId: FileIdentity,
  scriptId: FileIdentity | null
): Promise<readonly FileIdentity[]> {
  const extras: FileIdentity[] = []
  const seen = new Set<string>([executableId[0], ...(scriptId ? [scriptId[0]] : [])])
  const add = async (candidate: string | null): Promise<string | null> => {
    if (!candidate || seen.has(candidate)) {
      return null
    }
    const id = await fileIdentity(candidate)
    if (!id || seen.has(id[0])) {
      return null
    }
    seen.add(id[0])
    extras.push(id)
    return id[0]
  }
  const shimTarget = await add(await resolveCmdShimTarget(executableId))
  for (const candidate of [shimTarget, scriptId?.[0], executableId[0]]) {
    if (candidate) {
      await add(npmPackageJsonFor(candidate))
    }
  }
  return extras
}

/** Observe executable + shim/script/package identity without running the CLI; null when unreadable so callers fail closed. */
export async function agentExecutableStamp(input: CommandStampInput): Promise<string | null> {
  if (!input.command) {
    return null
  }
  const { executable, script } = await resolveCommandPaths(input)
  const executableId = await fileIdentity(executable)
  const scriptId = executableId && script ? await fileIdentity(script) : null
  if (!executableId || (script && !scriptId)) {
    return null
  }
  return JSON.stringify([
    executableId,
    scriptId,
    await resolveTargetIdentities(executableId, scriptId)
  ])
}

async function fileStamp(
  path: string,
  byContent = false,
  onBytes?: (bytes: Buffer) => void
): Promise<unknown> {
  try {
    const target = await realpath(path)
    if (!byContent) {
      const info = await stat(target)
      return [target, info.ino, info.size, info.ctimeMs, info.mtimeMs]
    }
    const opened = await openLocalRegularFile(target).catch(() => null)
    if (!opened) {
      const info = await stat(target)
      return [target, info.ino, info.size, info.ctimeMs, info.mtimeMs]
    }
    const { handle, stats: info } = opened
    const identity = [target, info.ino, info.size, info.ctimeMs, info.mtimeMs]
    try {
      if (info.size > MAX_HASHED_CONFIG_BYTES) {
        return identity
      }
      // A launch may atomically rewrite settings with identical bytes; a new inode or time with the
      // same bytes must not look like a change, or every probe would expire its own listing.
      const bytes = await readLocalFileBounded(handle, MAX_HASHED_CONFIG_BYTES, info.size)
      onBytes?.(bytes)
      const digest = createHash('sha256').update(bytes).digest('hex')
      return [target, 'sha256', digest]
    } catch {
      // A config that grew past the cap or cannot be read (e.g. Windows EBUSY) keeps the identity stamp.
      return identity
    } finally {
      await handle.close().catch(() => undefined)
    }
  } catch {
    return [path, 'unknown']
  }
}

/** Observe install/config identity without running the CLI; config contents are only hashed. */
export async function agentModelCatalogInputStamp(input: {
  command: string
  prefixArgs?: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
  configFiles?: readonly string[]
  referencedFileFor?: (bytes: Buffer) => string | undefined
  credentialFiles?: readonly string[]
  onConfigFileRead?: (file: string, bytes: Buffer) => void
}): Promise<string> {
  const { executable, script } = await resolveCommandPaths(input)
  const executableId = await fileIdentity(executable)
  const scriptId = script ? await fileIdentity(script) : null
  const targetExtras = executableId ? await resolveTargetIdentities(executableId, scriptId) : []
  const env = Object.entries(input.env)
    .filter(([key]) => CATALOG_ENV.test(key))
    .sort(([left], [right]) => left.localeCompare(right))
  return createHash('sha256')
    .update(
      JSON.stringify([
        executableId ?? [executable, 'unknown'],
        script ? (scriptId ?? [script, 'unknown']) : null,
        targetExtras,
        input.prefixArgs ?? [],
        env,
        await Promise.all(
          (input.configFiles ?? []).map(async (file) => {
            let referenced: string | undefined
            const stamp = await fileStamp(resolve(input.cwd, file), true, (bytes) => {
              input.onConfigFileRead?.(file, bytes)
              referenced = input.referencedFileFor?.(bytes)
            })
            return referenced ? [stamp, await fileStamp(referenced, true)] : stamp
          })
        ),
        await Promise.all(
          (input.credentialFiles ?? []).map((file) => fileStamp(resolve(input.cwd, file)))
        )
      ])
    )
    .digest('hex')
}
