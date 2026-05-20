// study/2b_zouk_daemon.js
// ============================================================
// WITH-AGENT SIDE (zouk-style daemon). Same role as 1b, but speaks
// the zouk envelope instead of raw stream-json:
//
//   stream-json events  --normalize-->  { kind: text|tool_start|thinking }
//   session_id          --------------> agent:session
//   result              --------------> agent:status idle
//   first prompt        --------------> wakeMessage from agent:start
//   follow-ups          --------------> agent:deliver
//
// This is the shape zouk-daemon actually uses on the wire — it's
// what makes one daemon able to host many agents over one socket.
//
// PAIR: study/2a_zouk_server.js  (start that first)
// RUN:  npx --prefix zouk-daemon tsx study/2b_zouk_daemon.js
// ============================================================

import { spawn } from "child_process";
import os from "os";
import WebSocket from "ws";

const PORT = 9877;

const CLAUDE_ARGS = [
  "--dangerously-skip-permissions",
  "--verbose",
  "--output-format", "stream-json",
  "--input-format", "stream-json",
  "--model", "sonnet",
];
const baseEnv = { ...process.env, FORCE_COLOR: "0" };
delete baseEnv.CLAUDECODE;

console.log(`[DAEMON] Connecting to ws://localhost:${PORT} ...`);
const ws = new WebSocket(`ws://localhost:${PORT}`);

// agentId → { proc, buf }
const agents = new Map();

ws.on("open", () => {
  console.log(`[DAEMON] Connected. Sending 'ready' handshake.`);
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
    console.log(`[DAEMON] << agent:start ${msg.agentId}`);
    startAgent(msg.agentId, msg.wakeMessage);
  }

  if (msg.type === "agent:deliver") {
    const agent = agents.get(msg.agentId);
    if (!agent) return;
    console.log(`[DAEMON] << agent:deliver ${msg.agentId}: ${msg.content.slice(0, 80)}`);
    writeUserMessage(agent.proc, msg.content);
  }
});

ws.on("close", () => {
  console.log(`[DAEMON] Disconnected from server.`);
  for (const [, agent] of agents) {
    try { agent.proc.kill(); } catch { }
  }
});

ws.on("error", (err) => {
  console.log(`[DAEMON] WS error: ${err.message}`);
});

function startAgent(agentId, wakeMessage) {
  const proc = spawn("claude", CLAUDE_ARGS, { stdio: ["pipe", "pipe", "pipe"], env: baseEnv });
  agents.set(agentId, { proc, buf: "" });
  sendStatus(agentId, "starting");

  proc.stdout.on("data", (chunk) => {
    const agent = agents.get(agentId);
    if (!agent) return;
    agent.buf += chunk.toString();
    const lines = agent.buf.split("\n");
    agent.buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        normalizeAndEmit(agentId, ev);
      } catch { }
    }
  });

  proc.stderr.on("data", (d) => {
    const s = d.toString().trim();
    if (s) console.log(`[CLAUDE:stderr] ${s.slice(0, 200)}`);
  });

  proc.on("exit", (code, signal) => {
    console.log(`[DAEMON] Claude for ${agentId} exited (code=${code} signal=${signal})`);
    sendStatus(agentId, "stopped");
    agents.delete(agentId);
  });

  // Deliver the wake message as the first user turn
  writeUserMessage(proc, wakeMessage?.content || "Hello");
  console.log(`[DAEMON] Spawned claude for ${agentId}, wake="${(wakeMessage?.content || "").slice(0, 80)}"`);
}

function writeUserMessage(proc, text) {
  const msg = { type: "user", message: { role: "user", content: [{ type: "text", text }] } };
  proc.stdin.write(JSON.stringify(msg) + "\n");
}

// ─── stream-json → zouk envelope ───
function normalizeAndEmit(agentId, ev) {
  if (ev.type === "system" && ev.subtype === "init") {
    ws.send(JSON.stringify({ type: "agent:session", agentId, sessionId: ev.session_id }));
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
      sendStatus(agentId, "busy");
      ws.send(JSON.stringify({ type: "agent:activity", agentId, entries }));
    }
    return;
  }

  if (ev.type === "result") {
    sendStatus(agentId, "idle");
    return;
  }
}

function sendStatus(agentId, status) {
  ws.send(JSON.stringify({ type: "agent:status", agentId, status }));
}

function shutdown(reason) {
  console.log(`\n[DAEMON] Shutting down (${reason})...`);
  for (const [, agent] of agents) {
    try { agent.proc.kill(); } catch { }
  }
  try { ws.close(); } catch { }
  setTimeout(() => process.exit(0), 100).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
