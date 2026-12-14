import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, it } from 'vitest'
import {
  agentExecutableStamp,
  agentModelCatalogInputStamp
} from './agent-model-catalog-input-stamp'

it('invalidates the catalog stamp when the runnable CLI behind a same-named directory changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orca-catalog-path-'))
  try {
    const command = 'fixture-agent'
    const windows = process.platform === 'win32'
    const fileName = windows ? `${command}.cmd` : command
    const firstBin = join(root, 'first')
    const secondBin = join(root, 'second')
    const executable = join(secondBin, fileName)
    await mkdir(join(firstBin, fileName), { recursive: true })
    await mkdir(secondBin)
    await writeFile(executable, windows ? '@echo v1\r\n' : '#!/bin/sh\necho v1\n', { mode: 0o755 })

    const input = { command, cwd: root, env: { PATH: [firstBin, secondBin].join(delimiter) } }
    const previous = await agentModelCatalogInputStamp(input)
    await writeFile(executable, windows ? '@echo v2-updated\r\n' : '#!/bin/sh\necho v2-updated\n')

    const updated = await agentModelCatalogInputStamp(input)
    expect(updated).not.toBe(previous)
    expect(updated).toBe(await agentModelCatalogInputStamp({ ...input, command: executable }))

    const scoped = {
      ...input,
      env: { ...input.env, OPENAI_API_KEY: 'fixture-value', OPENCODE_CONFIG_CONTENT: '{}' }
    }
    const stamp = await agentModelCatalogInputStamp(scoped)
    expect(stamp).toMatch(/^[0-9a-f]{64}$/)
    expect(
      await agentModelCatalogInputStamp({
        ...scoped,
        env: { ...scoped.env, OPENAI_API_KEY: 'changed-fixture' }
      })
    ).not.toBe(stamp)
    expect(
      await agentModelCatalogInputStamp({
        ...scoped,
        env: { ...scoped.env, OPENCODE_CONFIG_CONTENT: '{"disabled_providers":["openai"]}' }
      })
    ).not.toBe(stamp)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('resolves relative configFiles and credentialFiles against input.cwd', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orca-catalog-rel-files-'))
  try {
    const command = join(root, process.platform === 'win32' ? 'agent.cmd' : 'agent')
    const workspace = join(root, 'workspace')
    const configPath = join(workspace, 'config', 'settings.json')
    const credPath = join(workspace, 'creds', 'token.json')
    await mkdir(join(workspace, 'config'), { recursive: true })
    await mkdir(join(workspace, 'creds'), { recursive: true })
    await writeFile(command, '', { mode: 0o755 })
    await writeFile(configPath, '{"v":1}')
    await writeFile(credPath, '{"token":"a"}')

    const relativeStamp = await agentModelCatalogInputStamp({
      command,
      cwd: workspace,
      env: {},
      configFiles: ['./config/settings.json'],
      credentialFiles: ['./creds/token.json']
    })
    const absoluteStamp = await agentModelCatalogInputStamp({
      command,
      cwd: workspace,
      env: {},
      configFiles: [configPath],
      credentialFiles: [credPath]
    })
    expect(relativeStamp).toBe(absoluteStamp)

    await writeFile(configPath, '{"v":2}')
    const afterConfigEdit = await agentModelCatalogInputStamp({
      command,
      cwd: workspace,
      env: {},
      configFiles: ['./config/settings.json'],
      credentialFiles: ['./creds/token.json']
    })
    expect(afterConfigEdit).not.toBe(relativeStamp)

    await writeFile(credPath, '{"token":"b-updated"}')
    const afterCredEdit = await agentModelCatalogInputStamp({
      command,
      cwd: workspace,
      env: {},
      configFiles: ['./config/settings.json'],
      credentialFiles: ['./creds/token.json']
    })
    expect(afterCredEdit).not.toBe(afterConfigEdit)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('follows npm .cmd shims and package.json on Windows upgrades and fails closed when unreadable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orca-catalog-cmd-shim-'))
  try {
    const pkgDir = join(root, 'node_modules', '@openai', 'codex')
    const binDir = join(pkgDir, 'bin')
    await mkdir(binDir, { recursive: true })
    const [pkgJson, cmdShim] = [join(pkgDir, 'package.json'), join(root, 'codex.cmd')]
    await Promise.all([
      writeFile(join(binDir, 'codex.js'), '#!/usr/bin/env node\n'),
      writeFile(pkgJson, '{"name":"@openai/codex","version":"0.167.0"}\n'),
      writeFile(
        cmdShim,
        `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n) ELSE (\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n`
      )
    ])
    const input = { command: cmdShim, cwd: root, env: {} }
    const [execBefore, catalogBefore] = await Promise.all([
      agentExecutableStamp(input),
      agentModelCatalogInputStamp(input)
    ])
    expect(execBefore).not.toBeNull()

    // Upgrade package.json while leaving codex.cmd and bin/codex.js untouched.
    await writeFile(pkgJson, '{"name":"@openai/codex","version":"0.177.4","extra":true}\n')
    expect(await agentExecutableStamp(input)).not.toBe(execBefore)
    expect(await agentModelCatalogInputStamp(input)).not.toBe(catalogBefore)

    // Unreadable binary fails closed (null) instead of causing restart loops.
    await unlink(cmdShim)
    expect(await agentExecutableStamp(input)).toBeNull()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
