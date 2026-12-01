// Where hooks come from: "hooks" in the user's config.json, and "hooks" in a
// project's .localcode/settings.json. A project's hooks only count in a folder
// the user trusts: a repository must never run commands on its own.

import { readFileSync, statSync } from 'fs'
import { join, resolve } from 'path'
import { ConfigManager } from '../config/ConfigManager'
import { oneLine, parseHooks, type Hook, type HookList } from './parse'

export * from './parse'

/** A settings file larger than this is not read. */
const MAX_SETTINGS_BYTES = 1024 * 1024

export function projectSettingsPath(cwd: string): string {
  return join(resolve(cwd), '.localcode', 'settings.json')
}

/** The project's "hooks" value; a missing file is no hooks. */
function readProjectHooks(file: string): { raw: unknown; problem?: string } {
  let size: number
  try {
    size = statSync(file).size
  } catch {
    return { raw: undefined }
  }
  if (size > MAX_SETTINGS_BYTES) return { raw: undefined, problem: '.localcode/settings.json is larger than 1 MB and was not read' }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { raw: undefined, problem: '.localcode/settings.json is not a JSON object' }
    return { raw: (parsed as Record<string, unknown>).hooks }
  } catch (err) {
    return { raw: undefined, problem: `.localcode/settings.json could not be read: ${oneLine((err as Error).message ?? String(err), 120)}` }
  }
}

/**
 * Every hook for `cwd` (null: no project folder). Read fresh each time, so an
 * edit to a settings file or a newly trusted folder counts at the next event.
 */
export function listHooks(cwd: string | null): HookList {
  const cm = ConfigManager.getInstance()
  const user = parseHooks((cm.get() as { hooks?: unknown }).hooks, 'user')
  const problems = [...user.problems]
  let project: Hook[] = []
  let projectFile: string | null = null
  let projectTrusted = false
  if (cwd) {
    projectFile = projectSettingsPath(cwd)
    projectTrusted = cm.isTrusted(resolve(cwd))
    const read = readProjectHooks(projectFile)
    if (read.problem) problems.push(read.problem)
    const parsed = parseHooks(read.raw, 'project')
    project = parsed.hooks
    problems.push(...parsed.problems)
  }
  return {
    active: [...user.hooks, ...(projectTrusted ? project : [])],
    user: user.hooks,
    project,
    projectFile,
    projectTrusted,
    problems,
  }
}
