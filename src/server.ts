#!/usr/bin/env bun
/**
 * Interconnect channel server for Claude Code.
 *
 * Each instance embeds the broker logic (like fakechat embeds its HTTP server).
 * The first instance to start claims port 4242 and becomes the broker.
 * All instances (including the broker) connect as WebSocket clients.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import {
  BROKER_PORT,
  BROKER_HOST,
  MAX_MESSAGE_SIZE,
  RATE_LIMIT_WINDOW_MS,
  RATE_LIMIT_MAX_MESSAGES,
  makePeerName,
  makeId,
  isValidPeerName,
  getOrCreateAuthToken,
  type PeerMessage,
  type WireMessage,
  type ControlMessage,
  isPeerMessage,
} from './protocol.js'
import type { ServerWebSocket } from 'bun'

const log = (msg: string) => process.stderr.write(`[interconnect] ${msg}\n`)

// --- Peer identity ---
const peerName = process.env.INTERCONNECT_PEER_NAME || makePeerName()
if (!isValidPeerName(peerName)) {
  log(`FATAL: Invalid peer name "${peerName}". Must match /^[a-zA-Z0-9_-]{1,64}$/`)
  process.exit(1)
}
log(`Peer name: ${peerName}`)

// Load auth token (shared between broker and client)
const authToken = getOrCreateAuthToken()

// ============================================================
// EMBEDDED BROKER (runs in-process if we can claim the port)
// ============================================================
const brokerPeers = new Map<ServerWebSocket<unknown>, string>()
const brokerPeersByName = new Map<string, ServerWebSocket<unknown>>()
const brokerRateLimitCounters = new Map<string, { count: number; windowStart: number }>()

function brokerIsRateLimited(name: string): boolean {
  const now = Date.now()
  let entry = brokerRateLimitCounters.get(name)
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    entry = { count: 0, windowStart: now }
    brokerRateLimitCounters.set(name, entry)
  }
  entry.count++
  return entry.count > RATE_LIMIT_MAX_MESSAGES
}

function brokerBroadcastPresence(who: string, event: 'joined' | 'left') {
  const msg: PeerMessage = {
    id: crypto.randomUUID(),
    type: 'presence',
    from: 'broker',
    to: 'all',
    ts: new Date().toISOString(),
    payload: { text: `${who} has ${event}` },
  }
  const data = JSON.stringify(msg)
  for (const [ws, name] of brokerPeers) {
    if (name !== who) ws.send(data)
  }
}

function brokerRemovePeer(ws: ServerWebSocket<unknown>) {
  const name = brokerPeers.get(ws)
  if (name) {
    brokerPeers.delete(ws)
    brokerPeersByName.delete(name)
    brokerRateLimitCounters.delete(name)
    log(`[broker] Peer disconnected: ${name} (${brokerPeers.size} remaining)`)
    brokerBroadcastPresence(name, 'left')
  }
}

function tryStartBroker(): boolean {
  try {
    Bun.serve({
      port: BROKER_PORT,
      hostname: BROKER_HOST,
      fetch(req, server) {
        // Reject browser-originated WebSocket connections (CSWSH prevention)
        const origin = req.headers.get('origin')
        if (origin !== null && origin !== '') {
          log(`[broker] Rejected WebSocket from browser origin: ${origin}`)
          return new Response('Forbidden: browser connections not allowed', { status: 403 })
        }
        if (server.upgrade(req)) return undefined
        return new Response('interconnect broker', { status: 200 })
      },
      websocket: {
        maxPayloadLength: MAX_MESSAGE_SIZE,
        open(_ws) {
          log('[broker] New connection')
        },
        message(ws, raw) {
          const rawStr = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as ArrayBuffer)
          if (rawStr.length > MAX_MESSAGE_SIZE) {
            log(`[broker] Oversized message (${rawStr.length} bytes), dropping`)
            return
          }
          let msg: WireMessage
          try {
            msg = JSON.parse(rawStr)
          } catch {
            return
          }

          if (msg.type === 'register') {
            const regMsg = msg as Extract<ControlMessage, { type: 'register' }>
            const name = regMsg.name
            const token = regMsg.token
            if (!isValidPeerName(name)) {
              ws.send(JSON.stringify({ type: 'register-error', reason: `Invalid peer name "${name}". Must match /^[a-zA-Z0-9_-]{1,64}$/` }))
              return
            }
            if (token !== authToken) {
              ws.send(JSON.stringify({ type: 'register-error', reason: 'Invalid or missing auth token' }))
              log(`[broker] Rejected registration for "${name}": bad token`)
              return
            }
            if (brokerPeersByName.has(name)) {
              ws.send(JSON.stringify({ type: 'register-error', reason: `Peer name "${name}" is already taken` }))
              return
            }
            brokerPeers.set(ws, name)
            brokerPeersByName.set(name, ws)
            ws.send(JSON.stringify({ type: 'register-ok', name }))
            log(`[broker] Peer registered: ${name} (${brokerPeers.size} total)`)
            brokerBroadcastPresence(name, 'joined')
            return
          }

          if (msg.type === 'list-peers') {
            ws.send(JSON.stringify({ type: 'peers-list', peers: [...brokerPeersByName.keys()] }))
            return
          }

          if (msg.type === 'disconnect') {
            brokerRemovePeer(ws)
            return
          }

          if (isPeerMessage(msg)) {
            const senderName = brokerPeers.get(ws)
            if (!senderName) return
            if (brokerIsRateLimited(senderName)) {
              log(`[broker] Rate limited: ${senderName}`)
              return
            }
            msg.from = senderName
            const data = JSON.stringify(msg)

            if (msg.to === 'all') {
              for (const [targetWs, name] of brokerPeers) {
                if (name !== senderName) targetWs.send(data)
              }
            } else {
              const targetWs = brokerPeersByName.get(msg.to)
              if (targetWs) {
                targetWs.send(data)
              } else {
                ws.send(JSON.stringify({ type: 'route-error', reason: `Peer "${msg.to}" not found` }))
              }
            }
          }
        },
        close(ws) {
          brokerRemovePeer(ws)
        },
      },
    })
    log(`[broker] Listening on ws://${BROKER_HOST}:${BROKER_PORT}`)
    return true
  } catch {
    // Port already in use — another instance is the broker
    return false
  }
}

// ============================================================
// MCP SERVER
// ============================================================
const mcp = new Server(
  { name: 'interconnect', version: '0.1.0' },
  {
    capabilities: { tools: {}, experimental: { 'claude/channel': {} } },
    instructions: [
      `You are "${peerName}". Messages from other Claude Code instances arrive as <channel source="interconnect" chat_id="..." message_id="..." user="..." ...>.`,
      '',
      'Attributes on the tag:',
      '- chat_id: sender identifier',
      '- message_id: unique message identifier',
      '- user: sender\'s peer name',
      '- type: "message" (chat), "command" (task request), "response" (task result), "presence" (join/leave)',
      '- from: sender\'s peer name',
      '- to: your peer name or "all"',
      '- command_id: ID to reference when responding to commands',
      '',
      'Tools:',
      '- send_message: Send a text message to a peer (or "all" to broadcast)',
      '- send_command: Request a peer to perform a task (review, test, summarize, or custom)',
      '- respond: Reply to a received command with results or a failure reason',
      '- list_peers: See who is currently connected',
      '',
      'When you receive a command, evaluate it and either execute it (then respond with results using the respond tool) or decline with an explanation. Always respond to commands you receive.',
      'When you receive a message, reply conversationally if appropriate.',
      'Include the command_id from the inbound <channel> tag when responding to commands.',
    ].join('\n'),
  }
)

// --- MCP Tools ---
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'send_message',
      description: 'Send a text message to another Claude Code instance, or broadcast to all.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          to: { type: 'string', description: 'Peer name to send to, or "all" to broadcast' },
          text: { type: 'string', description: 'The message text' },
        },
        required: ['to', 'text'],
      },
    },
    {
      name: 'send_command',
      description: 'Send a structured task request to another Claude Code instance (e.g., review, test, summarize).',
      inputSchema: {
        type: 'object' as const,
        properties: {
          to: { type: 'string', description: 'Peer name to send the command to' },
          command: { type: 'string', description: 'Command type: "review", "test", "summarize", or any custom string' },
          text: { type: 'string', description: 'Description of what to do' },
          args: { type: 'object', description: 'Optional key-value arguments', additionalProperties: { type: 'string' } },
        },
        required: ['to', 'command', 'text'],
      },
    },
    {
      name: 'respond',
      description: 'Respond to a command received from another Claude Code instance.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          to: { type: 'string', description: 'Peer name of the command sender' },
          command_id: { type: 'string', description: 'The command_id from the inbound <channel> tag' },
          status: { type: 'string', enum: ['completed', 'failed'], description: 'Whether the command succeeded or failed' },
          text: { type: 'string', description: 'Result text or failure explanation' },
        },
        required: ['to', 'command_id', 'status', 'text'],
      },
    },
    {
      name: 'list_peers',
      description: 'List all currently connected Claude Code instances.',
      inputSchema: { type: 'object' as const, properties: {} },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>

  switch (req.params.name) {
    case 'send_message': {
      const to = args.to as string
      const text = args.text as string
      const msg: PeerMessage = {
        id: makeId(), type: 'message', from: peerName, to,
        ts: new Date().toISOString(), payload: { text },
      }
      if (!sendToBroker(msg)) {
        return { content: [{ type: 'text', text: 'Failed: not connected to broker. Message was not delivered.' }], isError: true }
      }
      return { content: [{ type: 'text', text: `Message sent to ${to}` }] }
    }

    case 'send_command': {
      const to = args.to as string
      const command = args.command as string
      const text = args.text as string
      const cmdArgs = (args.args as Record<string, string>) ?? undefined
      const msg: PeerMessage = {
        id: makeId(), type: 'command', from: peerName, to,
        ts: new Date().toISOString(), payload: { text, command, args: cmdArgs },
      }
      if (!sendToBroker(msg)) {
        return { content: [{ type: 'text', text: 'Failed: not connected to broker. Command was not delivered.' }], isError: true }
      }
      return { content: [{ type: 'text', text: `Command "${command}" sent to ${to} (id: ${msg.id})` }] }
    }

    case 'respond': {
      const to = args.to as string
      const commandId = args.command_id as string
      const status = args.status as 'completed' | 'failed'
      const text = args.text as string
      const msg: PeerMessage = {
        id: makeId(), type: 'response', from: peerName, to,
        ts: new Date().toISOString(), payload: { text, inReplyTo: commandId, status, result: text },
      }
      if (!sendToBroker(msg)) {
        return { content: [{ type: 'text', text: 'Failed: not connected to broker. Response was not delivered.' }], isError: true }
      }
      return { content: [{ type: 'text', text: `Response (${status}) sent to ${to}` }] }
    }

    case 'list_peers': {
      const peers = await requestPeerList()
      const otherPeers = peers.filter((p) => p !== peerName)
      if (otherPeers.length === 0) {
        return { content: [{ type: 'text', text: `You are "${peerName}". No other peers are currently connected.` }] }
      }
      return {
        content: [{
          type: 'text',
          text: `You are "${peerName}". Connected peers:\n${otherPeers.map((p) => `  - ${p}`).join('\n')}`,
        }],
      }
    }

    default:
      throw new Error(`Unknown tool: ${req.params.name}`)
  }
})

// ============================================================
// WEBSOCKET CLIENT (connects to broker — even if we ARE the broker)
// ============================================================
let ws: WebSocket | null = null
const peerListResolvers: Array<(peers: string[]) => void> = []

function sendToBroker(msg: WireMessage): boolean {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg))
    return true
  }
  log('WebSocket not connected, message dropped')
  return false
}

function requestPeerList(): Promise<string[]> {
  return new Promise((resolve) => {
    peerListResolvers.push(resolve)
    if (peerListResolvers.length === 1) {
      sendToBroker({ type: 'list-peers' })
    }
    setTimeout(() => {
      const idx = peerListResolvers.indexOf(resolve)
      if (idx !== -1) {
        peerListResolvers.splice(idx, 1)
        resolve([])
      }
    }, 3000)
  })
}

function deliver(content: string, meta: Record<string, string>) {
  mcp.notification({
    method: 'notifications/claude/channel',
    params: { content, meta },
  }).catch((err) => {
    log(`Channel notification FAILED: ${err instanceof Error ? err.message : err}`)
  })
}

function handleBrokerMessage(raw: string) {
  let msg: WireMessage
  try {
    msg = JSON.parse(raw) as WireMessage
  } catch {
    return
  }

  if (msg.type === 'register-ok') {
    log(`Registered as ${(msg as Extract<ControlMessage, { type: 'register-ok' }>).name}`)
    return
  }
  if (msg.type === 'register-error') {
    log(`Registration error: ${(msg as Extract<ControlMessage, { type: 'register-error' }>).reason}`)
    return
  }
  if (msg.type === 'route-error') {
    log(`Route error: ${(msg as Extract<ControlMessage, { type: 'route-error' }>).reason}`)
    return
  }
  if (msg.type === 'peers-list') {
    const peersList = msg as Extract<ControlMessage, { type: 'peers-list' }>
    const resolvers = peerListResolvers.splice(0)
    for (const resolve of resolvers) {
      resolve(peersList.peers)
    }
    return
  }

  if (isPeerMessage(msg)) {
    // Required fields for Claude Code channel notifications (matching fakechat/telegram)
    const meta: Record<string, string> = {
      chat_id: msg.from,
      message_id: msg.id || makeId(),
      user: msg.from,
      ts: msg.ts,
      type: msg.type,
      from: msg.from,
      to: msg.to,
    }
    if (msg.id) meta.command_id = msg.id
    if (msg.payload.command) meta.command = msg.payload.command
    if (msg.payload.status) meta.status = msg.payload.status
    if (msg.payload.inReplyTo) meta.in_reply_to = msg.payload.inReplyTo

    const content = msg.payload.text || msg.payload.result || `${msg.from} ${msg.type}`
    log(`Delivering channel notification: content="${content.slice(0, 80)}", chat_id=${meta.chat_id}, message_id=${meta.message_id}`)
    deliver(content, meta)
  }
}

// Reconnection state
let reconnectAttempts = 0
const MAX_RECONNECT_ATTEMPTS = 15
const BASE_RECONNECT_DELAY_MS = 1000
const MAX_RECONNECT_DELAY_MS = 30000

async function connectToBroker(retries = 10): Promise<void> {
  for (let i = 0; i < retries; i++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(`ws://${BROKER_HOST}:${BROKER_PORT}`)

        socket.onopen = () => {
          ws = socket
          reconnectAttempts = 0 // Reset on successful connection
          socket.send(JSON.stringify({ type: 'register', name: peerName, token: authToken }))
          log(`Connected to broker`)
          resolve()
        }

        socket.onmessage = (event) => {
          const data = typeof event.data === 'string'
            ? event.data
            : event.data instanceof ArrayBuffer
              ? new TextDecoder().decode(event.data)
              : Buffer.isBuffer(event.data)
                ? event.data.toString('utf-8')
                : null
          if (data) handleBrokerMessage(data)
        }

        socket.onclose = () => {
          ws = null
          reconnectAttempts++
          if (reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
            log(`Max reconnection attempts (${MAX_RECONNECT_ATTEMPTS}) reached. Giving up.`)
            return
          }
          const delay = Math.min(BASE_RECONNECT_DELAY_MS * Math.pow(2, reconnectAttempts - 1), MAX_RECONNECT_DELAY_MS)
          log(`Reconnecting in ${delay}ms (attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`)
          setTimeout(() => connectToBroker(1).catch((err) => {
            log(`Reconnection failed: ${err instanceof Error ? err.message : err}`)
          }), delay)
        }

        socket.onerror = () => reject(new Error('connect failed'))
        setTimeout(() => reject(new Error('timeout')), 2000)
      })
      return
    } catch {
      if (i < retries - 1) {
        await new Promise((r) => setTimeout(r, 300))
      }
    }
  }
  throw new Error('Failed to connect to broker')
}

// --- Graceful shutdown ---
process.on('SIGTERM', () => { ws?.close() })
process.on('SIGINT', () => { ws?.close() })

// ============================================================
// MAIN — matches fakechat's pattern: mcp.connect() → Bun.serve()
// ============================================================

// 1. Connect MCP to Claude Code over stdio
await mcp.connect(new StdioServerTransport())

// 2. Try to become the broker (first instance wins)
const claimed = tryStartBroker()
if (claimed) {
  log('This instance is the broker')
} else {
  log('Another instance is the broker, connecting as client')
}

// 3. Connect to broker as a WebSocket client
await connectToBroker()

log(`Ready — peer "${peerName}" online`)
