import { homedir } from 'node:os'
import { join } from 'node:path'

export const BROKER_PORT = Number(process.env.INTERCONNECT_BROKER_PORT) || 4242
export const BROKER_HOST = '127.0.0.1'
export const STATE_DIR = join(homedir(), '.claude', 'interconnect')
export const PID_FILE = join(STATE_DIR, 'broker.pid')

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
export type ControlMessage =
  | { type: 'register'; name: string }
  | { type: 'register-ok'; name: string }
  | { type: 'register-error'; reason: string }
  | { type: 'list-peers' }
  | { type: 'peers-list'; peers: string[] }
  | { type: 'disconnect' }

export type WireMessage = PeerMessage | ControlMessage

export function isPeerMessage(msg: WireMessage): msg is PeerMessage {
  return 'id' in msg && 'from' in msg && 'payload' in msg
}

export function isControlMessage(msg: WireMessage): msg is ControlMessage {
  return !isPeerMessage(msg)
}

export function makeId(): string {
  return crypto.randomUUID()
}

export function makePeerName(): string {
  const hex = crypto.getRandomValues(new Uint8Array(2))
  return `peer-${[...hex].map(b => b.toString(16).padStart(2, '0')).join('')}`
}
