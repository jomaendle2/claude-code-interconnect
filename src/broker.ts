#!/usr/bin/env bun
import { mkdirSync, writeFileSync, unlinkSync, existsSync } from 'node:fs'
import {
  BROKER_PORT,
  BROKER_HOST,
  STATE_DIR,
  PID_FILE,
  MAX_MESSAGE_SIZE,
  RATE_LIMIT_WINDOW_MS,
  RATE_LIMIT_MAX_MESSAGES,
  type WireMessage,
  type PeerMessage,
  isPeerMessage,
  isValidPeerName,
  getOrCreateAuthToken,
} from './protocol.js'

const log = (msg: string) => console.error(`[broker] ${msg}`)

// Ensure state directory exists
mkdirSync(STATE_DIR, { recursive: true })

// Write PID file
writeFileSync(PID_FILE, String(process.pid))
log(`PID ${process.pid} written to ${PID_FILE}`)

// Load auth token
const authToken = getOrCreateAuthToken()
log(`Auth token loaded (use INTERCONNECT_AUTH_TOKEN env var or file-based token)`)

// Peer registry: WebSocket → peer name
const peers = new Map<unknown, string>()
// Reverse lookup: peer name → WebSocket
const peersByName = new Map<string, unknown>()
// Rate limiting: peer name → { count, windowStart }
const rateLimitCounters = new Map<string, { count: number; windowStart: number }>()

function isRateLimited(peerName: string): boolean {
  const now = Date.now()
  let entry = rateLimitCounters.get(peerName)
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    entry = { count: 0, windowStart: now }
    rateLimitCounters.set(peerName, entry)
  }
  entry.count++
  return entry.count > RATE_LIMIT_MAX_MESSAGES
}

function broadcastPresence(peerName: string, event: 'joined' | 'left') {
  const msg: PeerMessage = {
    id: crypto.randomUUID(),
    type: 'presence',
    from: 'broker',
    to: 'all',
    ts: new Date().toISOString(),
    payload: { text: `${peerName} has ${event}` },
  }
  const data = JSON.stringify(msg)
  for (const [ws, name] of peers) {
    if (name !== peerName) {
      ;(ws as { send(d: string): void }).send(data)
    }
  }
}

function removePeer(ws: unknown) {
  const name = peers.get(ws)
  if (name) {
    peers.delete(ws)
    peersByName.delete(name)
    rateLimitCounters.delete(name)
    log(`Peer disconnected: ${name} (${peers.size} remaining)`)
    broadcastPresence(name, 'left')

    // Auto-shutdown when no peers connected (unless INTERCONNECT_BROKER_PERSIST is set)
    if (peers.size === 0 && !process.env.INTERCONNECT_BROKER_PERSIST) {
      log('No peers remaining, shutting down')
      cleanup()
      process.exit(0)
    }
  }
}

function cleanup() {
  try {
    if (existsSync(PID_FILE)) unlinkSync(PID_FILE)
  } catch {
    // Ignore cleanup errors
  }
}

process.on('SIGTERM', () => {
  log('SIGTERM received, shutting down')
  cleanup()
  process.exit(0)
})
process.on('SIGINT', () => {
  log('SIGINT received, shutting down')
  cleanup()
  process.exit(0)
})

const server = Bun.serve({
  port: BROKER_PORT,
  hostname: BROKER_HOST,

  fetch(req, server) {
    // Reject browser-originated WebSocket connections (CSWSH prevention).
    // CLI WebSocket clients send no Origin header; browsers always do per RFC 6455 §4.1.
    const origin = req.headers.get('origin')
    if (origin !== null && origin !== '') {
      log(`Rejected WebSocket from browser origin: ${origin}`)
      return new Response('Forbidden: browser connections not allowed', { status: 403 })
    }
    if (server.upgrade(req)) return undefined
    return new Response('interconnect broker', { status: 200 })
  },

  websocket: {
    maxPayloadLength: MAX_MESSAGE_SIZE,

    open(ws) {
      log('New WebSocket connection')
    },

    message(ws, raw) {
      const rawStr = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as ArrayBuffer)
      if (rawStr.length > MAX_MESSAGE_SIZE) {
        log(`Oversized message (${rawStr.length} bytes) from ${peers.get(ws) ?? 'unknown'}, dropping`)
        return
      }
      let msg: WireMessage
      try {
        msg = JSON.parse(rawStr)
      } catch {
        log('Invalid JSON received, ignoring')
        return
      }

      // Handle control messages
      if (msg.type === 'register') {
        const name = (msg as { name: string }).name
        const token = (msg as { token?: string }).token
        if (!isValidPeerName(name)) {
          ws.send(JSON.stringify({ type: 'register-error', reason: `Invalid peer name "${name}". Must match /^[a-zA-Z0-9_-]{1,64}$/` }))
          return
        }
        if (token !== authToken) {
          ws.send(JSON.stringify({ type: 'register-error', reason: 'Invalid or missing auth token' }))
          log(`Rejected registration for "${name}": bad token`)
          return
        }
        if (peersByName.has(name)) {
          ws.send(JSON.stringify({ type: 'register-error', reason: `Peer name "${name}" is already taken` }))
          return
        }
        peers.set(ws, name)
        peersByName.set(name, ws)
        ws.send(JSON.stringify({ type: 'register-ok', name }))
        log(`Peer registered: ${name} (${peers.size} total)`)
        broadcastPresence(name, 'joined')
        return
      }

      if (msg.type === 'list-peers') {
        ws.send(JSON.stringify({ type: 'peers-list', peers: [...peersByName.keys()] }))
        return
      }

      if (msg.type === 'disconnect') {
        removePeer(ws)
        return
      }

      // Handle peer messages — route to target
      if (isPeerMessage(msg)) {
        const senderName = peers.get(ws)
        if (!senderName) {
          log('Message from unregistered peer, ignoring')
          return
        }
        if (isRateLimited(senderName)) {
          log(`Rate limited: ${senderName}`)
          return
        }

        // Stamp the sender name (don't trust client-provided `from`)
        msg.from = senderName

        const data = JSON.stringify(msg)

        if (msg.to === 'all') {
          // Broadcast to all peers except sender
          let sent = 0
          for (const [targetWs, name] of peers) {
            if (name !== senderName) {
              ;(targetWs as { send(d: string): void }).send(data)
              sent++
            }
          }
          log(`Broadcast ${msg.type} from ${senderName} to ${sent} peer(s)`)
        } else {
          // Unicast to specific peer
          const targetWs = peersByName.get(msg.to) as { send(d: string): void } | undefined
          if (targetWs) {
            targetWs.send(data)
            log(`Routed ${msg.type} from ${senderName} to ${msg.to}`)
          } else {
            log(`Peer "${msg.to}" not found, notifying sender`)
            // Notify sender that target peer is not found
            ws.send(
              JSON.stringify({
                type: 'register-error',
                reason: `Peer "${msg.to}" not found`,
              })
            )
          }
        }
        return
      }

      log(`Unknown message type: ${(msg as { type: string }).type}`)
    },

    close(ws) {
      removePeer(ws)
    },
  },
})

log(`Broker listening on ws://${BROKER_HOST}:${BROKER_PORT}`)
