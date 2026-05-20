// study/4b_chat_daemon.js
// ============================================================
// QUESTION: What happens when an agent finishes a turn and
//           goes idle — then someone sends a new message?
//           How does the daemon resurrect a dead process and
//           maintain conversation continuity?
//
// INSIGHT:  The daemon caches the session ID when Claude exits
//           cleanly. On the next incoming message, it spawns a
//           fresh Claude process with --resume <sessionId>.
//           Claude picks up where it left off. The agent never
//           knows it died. This is the "serverless agent" pattern.
//
// This daemon demonstrates THREE delivery modes (matching real
// zouk-daemon's agentProcessManager):
//
//   1. FIRST MESSAGE → agent:start spawns Claude, delivers
//      the wake message as the initial prompt.
//
//   2. BUSY DELIVERY → if a message arrives while Claude is
//      still running (isIdle=false), it's written directly
//      to stdin as a new user message. Claude sees it mid-turn.
//
//   3. IDLE WAKE → if Claude has finished (exited with code 0)
//      and a new message arrives, the daemon re-spawns Claude
//      with --resume <cachedSessionId> and the new message.
//
// ← THIS IS THE KEY INSIGHT: mode 3. The process lifecycle
//    and the conversation lifecycle are decoupled. Sessions
//    survive process death. The daemon is a process supervisor
//    that provides the illusion of a persistent agent.
//
// PAIR: study/4a_chat_server.js  (start that first)
//       study/4c_chat_bridge_mcp.js  (spawned automatically)
// RUN:  npx --prefix zouk-daemon tsx study/4b_chat_daemon.js
// ============================================================

import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import WebSocket from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const WS_URL = "ws://localhost:9880";
const MCP_PATH = path.join(__dirname, "4c_chat_bridge_mcp.js");

const log = (msg) => console.error(`[DAEMON] ${msg}`);

// ─── agent state ───
let proc = null;
let buf = "";
let sessionId = null;
let isIdle = false;
let agentConfig = null;
let inbox = [];

// idle cache: when Claude exits cleanly, we remember its config + session
let idleCache = null; // { config, sessionId }

const ws = new WebSocket(WS_URL);

ws.on("open", () => {
  log("Connected. Sending ready.");
  ws.send(JSON.stringify({
    type: "ready",
    hostname: os.hostname(),
    runtimes: { claude: "1.0.0" },
    runningAgents: [],
  }));
});

ws.on("message", (data) => {
  const msg = JSON.parse(data.toString());

  if (msg.type === "agent:start") {
    log(`<< agent:start ${msg.agentId}`);
    agentConfig = msg.config;
    startAgent(msg.agentId, msg.config, msg.wakeMessage);
  }

  if (msg.type === "agent:deliver") {
    log(`<< agent:deliver: "${msg.message?.content?.slice(0, 60)}"`);
    deliverMessage(msg.agentId, msg.message);
  }
});

ws.on("close", () => {
  log("Disconnected from server.");
  cleanup();
});

ws.on("error", (err) => {
  log(`WS error: ${err.message}`);
});

// ─── agent lifecycle ───

function startAgent(agentId, config, wakeMessage) {
  if (proc) {
    log("Agent already running, ignoring start");
    return;
  }

  const serverUrl = config.serverUrl || "http://localhost:9881";

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `chat-daemon-`));
  const mcpCfg = path.join(tmpDir, "mcp.json");
  fs.writeFileSync(mcpCfg, JSON.stringify({
    mcpServers: {
      chat: {
        command: "node",
        args: [MCP_PATH],
        env: {
          CHAT_AGENT_ID: agentId,
          CHAT_SERVER_URL: serverUrl,
        },
      },
    },
  }, null, 2));

  const SYSTEM_PROMPT = `You are Alice, a helpful AI assistant participating in a team chat platform.

TOOLS (mcp__chat__*)
- send_message(target, content) — send a message to a channel. target format: "#general", "#random"
- read_history(channel) — read recent messages from a channel. channel format: "#general"
- check_messages() — check for any new undelivered messages

BEHAVIOR
- When you receive a message, respond helpfully and concisely.
- If asked to check another channel, use read_history to see what's there.
- Use send_message to reply. Always specify the target channel.
- Keep responses brief (1-3 sentences).
- You are a participant in this chat, not a passive responder.`;

  const args = [
    "--dangerously-skip-permissions",
    "--verbose",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--model", "sonnet",
    "--mcp-config", mcpCfg,
    "--append-system-prompt", SYSTEM_PROMPT,
  ];

  if (config.sessionId) {
    args.push("--resume", config.sessionId);
    log(`Resuming session ${config.sessionId.slice(0, 12)}…`);
  }

  const baseEnv = { ...process.env, FORCE_COLOR: "0" };
  delete baseEnv.CLAUDECODE;

  proc = spawn("claude", args, { stdio: ["pipe", "pipe", "pipe"], env: baseEnv });
  buf = "";
  isIdle = false;
  idleCache = null;

  sendStatus(agentId, "active");

  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try { handleStreamEvent(agentId, JSON.parse(line)); } catch {}
    }
  });

  proc.stderr.on("data", (d) => {
    const s = d.toString().trim();
    if (s) log(`stderr: ${s.slice(0, 200)}`);
  });

  proc.on("exit", (code, signal) => {
    log(`Claude exited (code=${code} signal=${signal})`);
    const wasProc = proc;
    proc = null;
    buf = "";

    if (code === 0) {
      // ← KEY: clean exit = cache for future resume
      idleCache = {
        config: { ...agentConfig, sessionId },
        sessionId,
      };
      log(`Cached idle state (session=${sessionId?.slice(0, 12)}…) — will --resume on next message`);
      sendStatus(agentId, "idle");

      // drain inbox: if messages arrived while exiting
      if (inbox.length > 0) {
        const nextMsg = inbox.shift();
        log(`Inbox has ${inbox.length + 1} queued — restarting immediately`);
        idleCache = null;
        startAgent(agentId, { ...agentConfig, sessionId }, nextMsg);
      }
    } else {
      idleCache = null;
      sendStatus(agentId, "stopped");
    }
  });

  // deliver the wake message
  if (wakeMessage) {
    const prompt = formatIncomingMessage(wakeMessage);
    writeUser(prompt);
    log(`Delivered wake message: "${wakeMessage.content?.slice(0, 60)}"`);
  }

  // stash tmpDir ref for cleanup
  proc._tmpDir = tmpDir;
}

function deliverMessage(agentId, message) {
  // Mode 1: agent is running and busy → write directly to stdin
  if (proc && !isIdle) {
    log(`[DELIVER] busy mode — writing to stdin`);
    const prompt = `New message received:\n\n${formatIncomingMessage(message)}\n\nRespond as appropriate.`;
    writeUser(prompt);
    sendActivity({ kind: "text", text: "[message delivered via stdin while busy]" });
    return;
  }

  // Mode 2: agent is running but idle → wake it via stdin
  if (proc && isIdle && sessionId) {
    log(`[DELIVER] idle mode — waking via stdin`);
    isIdle = false;
    const prompt = `New message received:\n\n${formatIncomingMessage(message)}\n\nRespond as appropriate.`;
    writeUser(prompt);
    sendStatus(agentId, "active");
    return;
  }

  // Mode 3: agent has exited (idleCache set) → respawn with --resume
  if (!proc && idleCache) {
    log(`[DELIVER] wake-from-dead mode — respawning with --resume ${idleCache.sessionId?.slice(0, 12)}…`);
    const cachedConfig = idleCache.config;
    idleCache = null;
    startAgent(agentId, cachedConfig, message);
    return;
  }

  // Fallback: queue it
  log(`[DELIVER] no agent available — queueing`);
  inbox.push(message);
}

function formatIncomingMessage(msg) {
  const target = msg.channel_type === "dm"
    ? `dm:@${msg.channel_name}`
    : `#${msg.channel_name}`;
  const time = msg.timestamp || new Date().toISOString();
  return `[target=${target} msg=${(msg.message_id || "").slice(0, 8)} time=${time} type=${msg.sender_type}] @${msg.sender_name}: ${msg.content}`;
}

// ─── stream-json → envelope ───

function handleStreamEvent(agentId, ev) {
  if (ev.type === "system" && ev.subtype === "init") {
    sessionId = ev.session_id;
    log(`Session: ${sessionId?.slice(0, 12)}…`);
    ws.send(JSON.stringify({ type: "agent:session", agentId, sessionId }));
    return;
  }

  if (ev.type === "assistant") {
    const entries = [];
    for (const block of ev.message?.content || []) {
      if (block.type === "text" && block.text) {
        entries.push({ kind: "text", text: block.text });
      } else if (block.type === "tool_use") {
        entries.push({ kind: "tool_start", toolName: block.name, toolInput: block.input });
      } else if (block.type === "thinking") {
        entries.push({ kind: "thinking", text: block.thinking || block.text });
      }
    }
    if (entries.length) {
      isIdle = false;
      ws.send(JSON.stringify({ type: "agent:activity", agentId, entries }));
    }
    return;
  }

  if (ev.type === "result") {
    if (ev.session_id) sessionId = ev.session_id;
    isIdle = true;
    log(`Turn complete — agent is idle`);

    // ← KEY: check inbox before declaring idle
    if (inbox.length > 0 && sessionId) {
      const nextMsg = inbox.shift();
      log(`Inbox drained — delivering next message via stdin`);
      isIdle = false;
      const prompt = `New message received:\n\n${formatIncomingMessage(nextMsg)}\n\nRespond as appropriate.`;
      writeUser(prompt);
      return;
    }

    sendStatus(agentId, "idle");
    return;
  }
}

function writeUser(text) {
  if (!proc) return;
  const m = { type: "user", message: { role: "user", content: [{ type: "text", text }] } };
  proc.stdin.write(JSON.stringify(m) + "\n");
}

function sendStatus(agentId, status) {
  try { ws.send(JSON.stringify({ type: "agent:status", agentId, status })); } catch {}
}

function sendActivity(entry) {
  try { ws.send(JSON.stringify({ type: "agent:activity", agentId: "agent-alice-001", entries: [entry] })); } catch {}
}

function cleanup() {
  try { proc?.kill(); } catch {}
  try {
    if (proc?._tmpDir) fs.rmSync(proc._tmpDir, { recursive: true, force: true });
  } catch {}
}

function shutdown(reason) {
  log(`Shutting down (${reason})`);
  cleanup();
  try { ws.close(); } catch {}
  setTimeout(() => process.exit(0), 200).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
