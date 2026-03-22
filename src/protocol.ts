import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'

export const BROKER_PORT = Number(process.env.INTERCONNECT_BROKER_PORT) || 4242
export const BROKER_HOST = '127.0.0.1'
export const STATE_DIR = join(homedir(), '.claude', 'interconnect')
export const PID_FILE = join(STATE_DIR, 'broker.pid')
export const MAX_MESSAGE_SIZE = 1024 * 1024 // 1 MB
export const RATE_LIMIT_WINDOW_MS = 1000  // 1 second window
export const RATE_LIMIT_MAX_MESSAGES = 50 // max messages per window per peer

export type MessageType = 'message' | 'command' | 'response' | 'presence'

export interface PeerMessage {
  id: string
  type: MessageType
  from: string
  to: string // peer name or 'all' for broadcast
  ts: string
  payload: {
    text?: string
    command?: string
    args?: Record<string, string>
    inReplyTo?: string
    status?: 'accepted' | 'completed' | 'failed'
    result?: string
  }
}

// Control messages between channel server and broker (not forwarded to Claude)
export const AUTH_TOKEN_ENV = 'INTERCONNECT_AUTH_TOKEN'
export const AUTH_TOKEN_FILE = join(STATE_DIR, 'auth.token')

/**
 * Get or create the auth token.
 * Priority: env var > file > generate and persist.
 */
export function getOrCreateAuthToken(): string {
  const envToken = process.env[AUTH_TOKEN_ENV]
  if (envToken) return envToken

  try {
    const fileToken = readFileSync(AUTH_TOKEN_FILE, 'utf-8').trim()
    if (fileToken) return fileToken
  } catch {
    // File doesn't exist yet
  }

  const token = crypto.randomUUID()
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(AUTH_TOKEN_FILE, token, { mode: 0o600 })
  return token
}

export type ControlMessage =
  | { type: 'register'; name: string; token: string }
  | { type: 'register-ok'; name: string }
  | { type: 'register-error'; reason: string }
  | { type: 'list-peers' }
  | { type: 'peers-list'; peers: string[] }
  | { type: 'disconnect' }

export type WireMessage = PeerMessage | ControlMessage

const VALID_PEER_MESSAGE_TYPES: Set<string> = new Set(['message', 'command', 'response', 'presence'])

export function isPeerMessage(msg: WireMessage): msg is PeerMessage {
  return (
    'id' in msg &&
    'from' in msg &&
    'to' in msg &&
    'payload' in msg &&
    'type' in msg &&
    typeof (msg as PeerMessage).type === 'string' &&
    VALID_PEER_MESSAGE_TYPES.has((msg as PeerMessage).type)
  )
}

export function isControlMessage(msg: WireMessage): msg is ControlMessage {
  return !isPeerMessage(msg)
}

export function makeId(): string {
  return crypto.randomUUID()
}

const PEER_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/

export function isValidPeerName(name: string): boolean {
  return PEER_NAME_RE.test(name)
}

export function makePeerName(): string {
  const hex = crypto.getRandomValues(new Uint8Array(2))
  return `peer-${[...hex].map(b => b.toString(16).padStart(2, '0')).join('')}`
}
