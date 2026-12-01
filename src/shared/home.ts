import * as path from 'path'
import * as os from 'os'

/** The user's home dir (LOCALCODE_HOME overrides it); read at call time. */
export function userHome(): string {
  return process.env.LOCALCODE_HOME ?? os.homedir()
}

/** The .localcode data dir. LOCALCODE_HOME overrides the home dir (tests, sandboxes); read at call time. */
export function localcodeHome(): string {
  return path.join(userHome(), '.localcode')
}

/** Where a chat (no project) runs: never shown to the user, created when a chat first needs it. */
export function scratchDir(): string {
  return path.join(localcodeHome(), 'scratch')
}
