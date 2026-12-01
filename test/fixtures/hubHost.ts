// Hosts the agent hub in a separate process, so a test can kill it hard.
// Run with vite-node; LOCALCODE_HOME picks the hub. Prints 'hosting' once ready.
import { HubClient } from '../../src/hub/client'

const c = await HubClient.connect()
await c.register({ name: 'host', kind: 'localcode', cwd: process.cwd(), state: 'idle' })
process.stdout.write(c.hosting ? 'hosting\n' : 'joined\n')
setInterval(() => {}, 60_000)
