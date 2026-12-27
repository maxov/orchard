import { createConnection } from 'node:net'
import { control } from './socket.ts'

if (process.argv[2] !== 'v1') {
  console.error('Expected orchard-rpc v1')
  process.exit(2)
}
const socket = createConnection(control)
socket.on('error', () => {
  console.error('Cannot reach Orchard. Check service and orchard group membership.')
  process.exit(1)
})
socket.on('close', () => process.stdin.destroy())
process.stdin.pipe(socket).pipe(process.stdout)
