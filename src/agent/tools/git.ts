import { existsSync } from 'fs'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { ToolResult } from '../../shared/types'
import { runArgv, runShell } from './shell'

/**
 * A branch name git accepts (git check-ref-format, for one branch). It also
 * may not start with "-", so git never reads it as an option.
 */
export function isBranchName(name: string): boolean {
  if (!name || name === '@' || name.startsWith('-') || name.startsWith('.') || name.startsWith('/')) return false
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false
  for (const ch of name) {
    const c = ch.codePointAt(0)!
    if (c <= 0x20 || c === 0x7f || c === 0x5c || '~^:?*['.includes(ch)) return false // 0x5c: backslash
  }
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false
  return name.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'))
}

const BAD_BRANCH = 'Not a valid branch name.'

// Model-supplied names and messages go to git as arguments, never through a shell.
export async function gitBranchTool(action: string, name: string, cwd: string): Promise<ToolResult> {
  if (action !== 'create' && action !== 'checkout' && action !== 'delete') return runArgv('git', ['branch', '-a'], cwd)
  if (!name) return { success: false, output: '', error: 'Branch name required' }
  if (!isBranchName(name)) return { success: false, output: '', error: BAD_BRANCH }
  switch (action) {
    case 'create': return runArgv('git', ['checkout', '-b', name], cwd)
    case 'checkout': return runArgv('git', ['checkout', name], cwd)
    case 'delete': return runArgv('git', ['branch', '-d', name], cwd)
  }
}

export async function gitStashTool(action: string, message: string, cwd: string): Promise<ToolResult> {
  switch (action) {
    case 'pop':  return runShell('git stash pop', cwd)
    case 'list': return runShell('git stash list', cwd)
    case 'drop': return runShell('git stash drop', cwd)
    default: return runArgv('git', message ? ['stash', 'push', '-m', message] : ['stash'], cwd)
  }
}

/** `git add -A`, then a commit with the message as one argument. */
export async function gitCommitTool(message: string, cwd: string, signal?: AbortSignal): Promise<ToolResult> {
  const added = await runArgv('git', ['add', '-A'], cwd, undefined, signal)
  if (!added.success) return added
  return runArgv('git', ['commit', '-m', message], cwd, undefined, signal)
}

/** The last commits; `limit` is clamped to a whole number from 1 to 1000 (default 20). */
export function gitLogTool(limit: unknown, cwd: string, signal?: AbortSignal): Promise<ToolResult> {
  const n = Math.trunc(Number(limit))
  const count = Number.isFinite(n) && n >= 1 ? Math.min(n, 1000) : 20
  return runArgv('git', ['log', '--oneline', `-${count}`], cwd, undefined, signal)
}

export async function runTestsTool(cwd: string, onOutput?: (chunk: string) => void, signal?: AbortSignal): Promise<ToolResult> {
  if (existsSync(join(cwd, 'package.json'))) {
    try {
      const pkg = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf-8'))
      if (pkg.scripts?.test) return runShell('npm test', cwd, onOutput, signal)
    } catch {}
  }
  if (existsSync(join(cwd, 'Cargo.toml'))) return runShell('cargo test', cwd, onOutput, signal)
  if (existsSync(join(cwd, 'go.mod')))     return runShell('go test ./...', cwd, onOutput, signal)
  if (existsSync(join(cwd, 'pytest.ini')) || existsSync(join(cwd, 'pyproject.toml')))
    return runShell('python3 -m pytest', cwd, onOutput, signal)
  if (existsSync(join(cwd, 'pom.xml')))    return runShell('mvn test -q', cwd, onOutput, signal)
  if (existsSync(join(cwd, 'build.gradle')) || existsSync(join(cwd, 'build.gradle.kts')))
    return runShell('./gradlew test', cwd, onOutput, signal)

  return { success: false, output: '', error: 'No test runner detected. Run tests manually with run_shell.' }
}
