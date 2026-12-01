import { createHash } from 'crypto'
import * as os from 'os'
import * as path from 'path'
import { localcodeHome } from '../shared/home'

function userName(): string {
  try { return os.userInfo().username } catch { return process.env.USERNAME ?? process.env.USER ?? 'user' }
}

/**
 * Where the hub listens: `<localcodeHome()>/hub.sock` on POSIX, a per-user named
 * pipe on Windows. With LOCALCODE_HOME set the pipe name gets a hash of the home,
 * so tests and sandboxes never meet the real hub. Read at call time.
 */
export function hubAddress(): string {
  if (process.platform === 'win32') {
    let name = `localcode-hub-${userName()}`
    if (process.env.LOCALCODE_HOME !== undefined) {
      name += '-' + createHash('sha1').update(localcodeHome()).digest('hex').slice(0, 8)
    }
    return `\\\\.\\pipe\\${name}`
  }
  return path.join(localcodeHome(), 'hub.sock')
}
