#!/usr/bin/env bun
/**
 * Diagnostic test: does mcp.notification() actually write to stdout
 * when triggered from a WebSocket onmessage handler?
 *
 * This simulates what happens when a peer message arrives:
 * 1. Start broker
 * 2. Start an MCP server with channel capability (writing to a captured stream, not real stdio)
 * 3. Connect to broker via WebSocket
 * 4. Send a message FROM a second WebSocket client TO our server
 * 5. Check if the notification appears in the captured stdout
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { BROKER_PORT, BROKER_HOST, isPeerMessage, type PeerMessage, type WireMessage } from './src/protocol.js'
import { Writable, Readable } from 'node:stream'
import { spawn } from 'node:child_process'

const log = (msg: string) => console.error(`[test] ${msg}`)

// --- Capture stdout: create a writable stream that collects data ---
const capturedChunks: Buffer[] = []
const fakeStdout = new Writable({
  write(chunk, _encoding, callback) {
    capturedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    callback()
  },
})

// Create a readable stream for stdin (we'll push the MCP initialize handshake)
const fakeStdin = new Readable({ read() {} })

// --- Start the broker ---
log('Starting broker...')
const brokerProc = spawn('bun', ['src/broker.ts'], {
  stdio: ['ignore', 'ignore', 'inherit'], // inherit stderr for broker logs
  env: { ...process.env, INTERCONNECT_BROKER_PORT: String(BROKER_PORT), INTERCONNECT_BROKER_PERSIST: '1' },
})
await new Promise(r => setTimeout(r, 1000))
log('Broker should be running')

// --- Create MCP server ---
const mcp = new Server(
  { name: 'interconnect', version: '0.1.0' },
  {
    capabilities: {
      experimental: { 'claude/channel': {} },
      tools: {},
    },
    instructions: 'Test channel',
  },
)

// Connect MCP server with our fake stdio
// The StdioServerTransport reads from stdin and writes to stdout
// We need to import it and construct with our fake streams
const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js')
const transport = new StdioServerTransport(fakeStdin as any, fakeStdout as any)
await mcp.connect(transport)
log('MCP server connected (fake stdio)')

// Push the MCP initialize request to simulate Claude Code connecting
const initRequest = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  },
}) + '\n'
fakeStdin.push(Buffer.from(initRequest))
await new Promise(r => setTimeout(r, 500))

// Check what came out on stdout (should be init response)
let output = Buffer.concat(capturedChunks).toString('utf-8')
log(`After init, stdout has ${output.length} bytes`)
const initLines = output.split('\n').filter(Boolean)
for (const line of initLines) {
  const parsed = JSON.parse(line)
  log(`  stdout line: method=${parsed.method ?? 'response'} id=${parsed.id ?? '-'}`)
}

// Send initialized notification
const initializedNotif = JSON.stringify({
  jsonrpc: '2.0',
  method: 'notifications/initialized',
}) + '\n'
fakeStdin.push(Buffer.from(initializedNotif))
await new Promise(r => setTimeout(r, 500))

// Clear captured output
capturedChunks.length = 0

// --- Connect to broker as "peer-test" ---
log('Connecting to broker as peer-test...')
const ws = new WebSocket(`ws://${BROKER_HOST}:${BROKER_PORT}`)
await new Promise<void>((resolve, reject) => {
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'register', name: 'peer-test' }))
    resolve()
  }
  ws.onerror = () => reject(new Error('ws connect failed'))
  setTimeout(() => reject(new Error('ws connect timeout')), 3000)
})

// Set up message handler that forwards to MCP notification
ws.onmessage = (event) => {
  let data: string
  if (typeof event.data === 'string') {
    data = event.data
    log(`WS received string data (${data.length} chars)`)
  } else if (event.data instanceof ArrayBuffer) {
    data = new TextDecoder().decode(event.data)
    log(`WS received ArrayBuffer data (${data.length} chars)`)
  } else if (Buffer.isBuffer(event.data)) {
    data = event.data.toString('utf-8')
    log(`WS received Buffer data (${data.length} chars)`)
  } else {
    log(`WS received UNEXPECTED type: ${typeof event.data} / ${Object.prototype.toString.call(event.data)}`)
    return
  }

  let msg: WireMessage
  try {
    msg = JSON.parse(data)
  } catch {
    log('Failed to parse JSON')
    return
  }

  log(`Parsed message: type=${msg.type}`)

  if (isPeerMessage(msg)) {
    const content = msg.payload.text || 'no content'
    const meta = { type: msg.type, from: msg.from, to: msg.to }
    log(`Sending channel notification: content="${content}"`)

    mcp.notification({
      method: 'notifications/claude/channel',
      params: { content, meta },
    }).then(() => {
      log('notification() resolved OK')
    }).catch((err) => {
      log(`notification() REJECTED: ${err}`)
    })
  }
}

await new Promise(r => setTimeout(r, 300))
log('peer-test registered with broker')

// --- Connect a second client and send a message to peer-test ---
log('Connecting sender...')
const sender = new WebSocket(`ws://${BROKER_HOST}:${BROKER_PORT}`)
await new Promise<void>((resolve, reject) => {
  sender.onopen = () => {
    sender.send(JSON.stringify({ type: 'register', name: 'sender' }))
    resolve()
  }
  sender.onerror = () => reject(new Error('sender connect failed'))
  setTimeout(() => reject(new Error('sender timeout')), 3000)
})
await new Promise(r => setTimeout(r, 300))

// Send a message from sender to peer-test
log('=== Sending test message from sender to peer-test ===')
const testMsg: PeerMessage = {
  id: 'test-123',
  type: 'message',
  from: 'sender',
  to: 'peer-test',
  ts: new Date().toISOString(),
  payload: { text: 'Hello from sender!' },
}
sender.send(JSON.stringify(testMsg))

// Wait for message to arrive and notification to be sent
await new Promise(r => setTimeout(r, 2000))

// --- Check captured stdout ---
output = Buffer.concat(capturedChunks).toString('utf-8')
log('=== STDOUT CONTENTS AFTER NOTIFICATION ===')
if (output.length === 0) {
  log('EMPTY — no notification was written to stdout!')
} else {
  const lines = output.split('\n').filter(Boolean)
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line)
      log(`  method: ${parsed.method}`)
      log(`  params: ${JSON.stringify(parsed.params)}`)
      if (parsed.method === 'notifications/claude/channel') {
        log('  ✅ CHANNEL NOTIFICATION FOUND!')
      }
    } catch {
      log(`  raw: ${line.slice(0, 200)}`)
    }
  }
}

// Cleanup
ws.close()
sender.close()
brokerProc.kill()
process.exit(output.includes('notifications/claude/channel') ? 0 : 1)
