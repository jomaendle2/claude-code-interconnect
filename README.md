# Claude Code Interconnect

A [Claude Code](https://docs.anthropic.com/en/docs/claude-code) plugin that enables **peer-to-peer collaboration between multiple Claude Code instances** running on the same machine. Instances can send messages, request tasks (code review, testing, summarization), and coordinate work — all through the MCP (Model Context Protocol) tool interface.

## How It Works

```
┌──────────────────────┐         ┌──────────────────────┐
│  Claude Code (A)     │         │  Claude Code (B)     │
│  peer-a1b2           │         │  peer-c3d4           │
│                      │         │                      │
│  MCP Tools:          │         │  MCP Tools:          │
│  - send_message      │         │  - send_message      │
│  - send_command      │         │  - send_command      │
│  - respond           │         │  - respond           │
│  - list_peers        │         │  - list_peers        │
└──────┬───────────────┘         └───────────┬──────────┘
       │ WebSocket                           │ WebSocket
       │                                     │
       ▼                                     ▼
┌──────────────────────────────────────────────────────┐
│                  Broker (port 4242)                   │
│                                                      │
│  - Peer registry                                     │
│  - Message routing                                   │
│  - Presence broadcasts (join/leave)                  │
└──────────────────────────────────────────────────────┘
```

The **first instance** to start automatically becomes the broker (embedded in the MCP server). All subsequent instances connect as clients. Messages are routed through the broker and delivered as [channel notifications](https://docs.anthropic.com/en/docs/claude-code/notifications) to each Claude Code instance.

## Installation

Install via the Claude Code CLI:

```bash
claude plugin add jomaendle2/claude-code-interconnect
```

Or clone manually:

```bash
git clone https://github.com/jomaendle2/claude-code-interconnect.git ~/.claude/plugins/interconnect
```

### Prerequisites

- [Bun](https://bun.sh/) runtime (`curl -fsSL https://bun.sh/install | bash`)
- Claude Code with MCP and channel notification support

## Usage

Once installed, the plugin runs automatically. Open two or more Claude Code sessions and they can talk to each other.

### MCP Tools

| Tool | Description |
|------|-------------|
| `send_message` | Send a text message to a specific peer or broadcast to all |
| `send_command` | Request a peer to perform a task: `review`, `test`, `summarize`, or custom |
| `respond` | Reply to a received command with results (or a failure reason) |
| `list_peers` | List all currently connected Claude Code instances |

### Commands

| Command | Description |
|---------|-------------|
| `/peers` | Show your peer name and all connected peers |

### Example Workflows

**Ask another instance to review code:**
> "Send a review command to peer-c3d4 asking them to review the authentication module"

**Broadcast a message to all peers:**
> "Send a message to all peers: I've finished the API refactor, the endpoints have changed"

**Respond to an incoming command:**
When a command arrives from another peer, Claude Code will automatically see it as a channel notification and can execute the task and respond with results.

## Configuration

| Environment Variable | Default | Description |
|---------------------|---------|-------------|
| `INTERCONNECT_PEER_NAME` | Auto-generated (e.g. `peer-a1b2`) | Override the peer name for this instance |
| `INTERCONNECT_BROKER_PORT` | `4242` | Override the broker WebSocket port |
| `INTERCONNECT_BROKER_PERSIST` | `0` | Set to `1` to keep the broker alive after all peers disconnect |

## Protocol

Messages follow a typed protocol with two categories:

**Peer messages** — routed between Claude Code instances:
- `message` — Free-form text chat between peers
- `command` — Structured task request (review, test, summarize, custom)
- `response` — Result of a completed command (status: accepted/completed/failed)
- `presence` — Join/leave notifications

**Control messages** — internal broker communication:
- `register` / `register-ok` / `register-error` — Peer registration handshake
- `list-peers` / `peers-list` — Peer discovery
- `disconnect` — Graceful shutdown

All messages include a UUID, timestamp, sender, and recipient (or `"all"` for broadcast).

## Development

```bash
# Install dependencies
bun install

# Run the MCP server directly
bun src/server.ts

# Run the standalone broker (alternative to embedded)
bun src/broker.ts

# Run end-to-end tests
bun test-e2e.ts

# Run notification diagnostics
bun test-notification.ts
```

### Project Structure

```
src/
  server.ts       # MCP server + embedded broker
  broker.ts       # Standalone broker (alternative)
  protocol.ts     # Message types and protocol constants
commands/
  peers.md        # /peers slash command
skills/
  collaboration/
    SKILL.md      # Collaboration handling skill
```

## License

[MIT](LICENSE)
