#!/usr/bin/env bun
/**
 * End-to-end test: spawns two server processes, sends a message from one to the other,
 * and checks if the channel notification appears on stdout.
 */
import { spawn } from 'node:child_process'

const SERVER = new URL('./src/server.ts', import.meta.url).pathname

function startPeer(name: string): {
  proc: ReturnType<typeof spawn>
  stdout: string[]
  stderr: string[]
  sendJsonRpc: (msg: object) => void
} {
  const proc = spawn('bun', [SERVER], {
    env: { ...process.env, INTERCONNECT_PEER_NAME: name },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const stdout: string[] = []
  const stderr: string[] = []
  let stdoutBuf = ''

  proc.stdout!.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString()
    const lines = stdoutBuf.split('\n')
    stdoutBuf = lines.pop()! // keep incomplete line in buffer
    for (const line of lines) {
      if (line.trim()) {
        stdout.push(line)
        console.error(`[${name}:stdout] ${line}`)
      }
    }
  })

  proc.stderr!.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n')) {
      if (line.trim()) {
        stderr.push(line)
        console.error(`[${name}:stderr] ${line}`)
      }
    }
  })

  const sendJsonRpc = (msg: object) => {
    const json = JSON.stringify(msg)
    const frame = `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`
    proc.stdin!.write(frame)
  }

  return { proc, stdout, stderr, sendJsonRpc }
}

async function sleep(ms: number) {
  return new Promise(r => setTimeout(r, ms))
}

async function main() {
  console.error('\n=== Starting peer A (alice) ===')
  const alice = startPeer('alice')
  await sleep(2000)

  console.error('\n=== Starting peer B (bob) ===')
  const bob = startPeer('bob')
  await sleep(2000)

  // Initialize MCP on both
  const initMsg = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: { experimental: { 'claude/channel': {} } },
      clientInfo: { name: 'test', version: '1.0' },
    },
  }
  alice.sendJsonRpc(initMsg)
  bob.sendJsonRpc(initMsg)
  await sleep(1000)

  // Send initialized notification
  const initializedMsg = { jsonrpc: '2.0', method: 'notifications/initialized' }
  alice.sendJsonRpc(initializedMsg)
  bob.sendJsonRpc(initializedMsg)
  await sleep(500)

  // Alice calls send_message tool to send to bob
  console.error('\n=== Alice sends message to bob ===')
  alice.sendJsonRpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: { to: 'bob', text: 'Hello from Alice!' },
    },
  })
  await sleep(2000)

  // Check bob's stdout for channel notification
  console.error('\n=== Checking bob\'s stdout for channel notification ===')
  const channelNotification = bob.stdout.find(line => line.includes('notifications/claude/channel'))
  if (channelNotification) {
    console.error('SUCCESS: Bob received channel notification!')
    console.error(`Notification: ${channelNotification}`)

    // Parse and check for required fields
    try {
      const parsed = JSON.parse(channelNotification)
      const meta = parsed.params?.meta
      console.error(`\nMeta fields:`)
      console.error(`  chat_id: ${meta?.chat_id}`)
      console.error(`  message_id: ${meta?.message_id}`)
      console.error(`  user: ${meta?.user}`)
      console.error(`  from: ${meta?.from}`)
      console.error(`  type: ${meta?.type}`)
    } catch {}
  } else {
    console.error('FAILURE: Bob did NOT receive channel notification')
    console.error(`Bob stdout lines (${bob.stdout.length}):`)
    for (const line of bob.stdout) {
      console.error(`  ${line.slice(0, 200)}`)
    }
  }

  // Also check bob's stderr for delivery logs
  const deliveryLog = bob.stderr.find(line => line.includes('Delivering channel notification'))
  if (deliveryLog) {
    console.error(`\nBob delivery log: ${deliveryLog}`)
  }
  const failLog = bob.stderr.find(line => line.includes('FAILED'))
  if (failLog) {
    console.error(`\nBob FAILURE log: ${failLog}`)
  }

  // Cleanup
  alice.proc.kill()
  bob.proc.kill()

  process.exit(channelNotification ? 0 : 1)
}

main().catch(err => {
  console.error(`Test error: ${err.message}`)
  process.exit(1)
})
