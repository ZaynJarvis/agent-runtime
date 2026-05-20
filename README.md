# Agent Runtime

Runnable demos that turn a CLI agent (Claude Code) into a managed daemon — from process spawning to multi-agent games to serverless session resurrection.

Companion code for [Building an Agent Daemon](https://blog.openviking.ai/post/agent-runtime/).

## Prerequisites

- Node.js 20+
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) installed and authenticated

## Setup

```bash
npm install
```

## Examples

Each example builds on the previous one. Run them in order to understand the progression.

### Step 1: Spawn and talk to Claude

```bash
node 0_run_claude.js
```

Minimal wrapper. Spawns Claude with `stream-json` I/O, reads NDJSON events, supports `/new` to reset sessions.

### Step 2: WebSocket server/daemon split

```bash
# Terminal 1
node 1a_ws_server.js

# Terminal 2
node 1b_ws_daemon.js
```

Server forwards prompts from stdin. Daemon spawns Claude locally and pipes events back over WebSocket. The server knows nothing about Claude.

### Step 3a: Zouk envelope protocol

```bash
# Terminal 1
node 2a_zouk_server.js

# Terminal 2
node 2b_zouk_daemon.js
```

Same split, but the daemon normalizes Claude's `stream-json` events into a generic envelope (`agent:status`, `agent:activity`, `agent:session`). This is what makes one daemon able to host multiple agents of different runtimes.

### Step 3b: Multi-agent gomoku with MCP tools

```bash
# Terminal 1: game server with TUI
node 3a_gomoku_server.js

# Terminal 2: black agent
node 3b_gomoku_daemon.js black

# Terminal 3: white agent
node 3b_gomoku_daemon.js white
```

Two Claude agents play gomoku on a 15×15 board. Each agent gets MCP tools (`view_board`, `place_stone`) injected by the daemon at spawn time. The game server manages turns. Neither agent knows the other exists.

### Step 4: Chat platform with session resurrection

```bash
# Terminal 1: chat server with TUI
node 4a_chat_server.js

# Terminal 2: agent daemon
node 4b_chat_daemon.js
```

An agent joins a team chat with MCP tools (`send_message`, `read_history`, `check_messages`). When idle, the process exits. When a new message arrives, the daemon respawns Claude with `--resume` — the agent never knows it died.

## Tests

```bash
node test_resume.js          # Session resume via --resume flag
node test_multiplex.js       # Multi-session multiplexing
node test_plaintext_input.js # Plain text I/O (non-JSON)
node test_new_command.js     # Session lifecycle hook firing
```

## License

MIT
