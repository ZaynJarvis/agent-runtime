// study/2a_zouk_server.js
// ============================================================
// NO-AGENT SIDE (zouk-style server). Same topology as 1a, but now
// the wire protocol is the zouk envelope — not raw stream-json.
//
// Envelope lets one socket carry many agents and gives the server
// semantically-labeled events (text / tool_start / thinking) so it
// can render a UI without parsing Claude's internals.
//
// Outbound (server → daemon):
//   agent:start   { agentId, config, wakeMessage }   — spawn this agent
//   agent:deliver { agentId, content }               — send user text
//
// Inbound (daemon → server):
//   ready         { hostname, runtimes }             — handshake
//   agent:status  { agentId, status }                — starting|idle|busy|stopped
//   agent:session { agentId, sessionId }             — for --resume later
//   agent:activity{ agentId, entries:[{kind,...}] }  — normalized events
//
// PAIR: study/2b_zouk_daemon.js
// RUN:  npx --prefix zouk-daemon tsx study/2a_zouk_server.js
// ============================================================

import readline from "readline";
import WebSocket, { WebSocketServer } from "ws";

const PORT = 9877;
const AGENT_ID = "agent-alice-001";

const wss = new WebSocketServer({ port: PORT });
console.log(`[SERVER] Listening on ws://localhost:${PORT}`);
console.log(`[SERVER] Start the daemon with:  npx --prefix zouk-daemon tsx study/2b_zouk_daemon.js\n`);

let daemonWS = null;

wss.on("connection", (ws) => {
  daemonWS = ws;
  console.log(`[SERVER] Daemon connected`);

  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString());

    if (msg.type === "ready") {
      const runtimes = Object.keys(msg.runtimes || {}).join(",") || "(none)";
      console.log(`[SERVER] << ready from ${msg.hostname} (runtimes: ${runtimes})`);
      // Auto-start one agent. In production this would be user-triggered.
      setTimeout(() => {
        console.log(`[SERVER] >> agent:start ${AGENT_ID}`);
        ws.send(JSON.stringify({
          type: "agent:start",
          agentId: AGENT_ID,
          config: { name: "alice", runtime: "claude", model: "sonnet" },
          wakeMessage: {
            sender_name: "richard",
            content: "Hey Alice, introduce yourself in one short sentence.",
            timestamp: new Date().toISOString(),
          },
        }));
      }, 300);
    }

    if (msg.type === "agent:status") {
      console.log(`[SERVER] << agent:status ${msg.agentId} → ${msg.status}`);
      if (msg.status === "idle") process.stdout.write("you> ");
    }

    if (msg.type === "agent:session") {
      console.log(`[SERVER] << agent:session ${msg.agentId} → ${msg.sessionId}`);
    }

    if (msg.type === "agent:activity") {
      for (const entry of msg.entries || []) {
        if (entry.kind === "text") {
          console.log(`[ACTIVITY] text: ${entry.text?.slice(0, 140)}`);
        } else if (entry.kind === "tool_start") {
          const input = JSON.stringify(entry.toolInput || {}).slice(0, 120);
          console.log(`[ACTIVITY] tool_start: ${entry.toolName}(${input})`);
        } else if (entry.kind === "thinking") {
          console.log(`[ACTIVITY] thinking: ${entry.text?.slice(0, 120)}`);
        } else {
          console.log(`[ACTIVITY] ${entry.kind}`);
        }
      }
    }
  });

  ws.on("close", () => {
    console.log(`[SERVER] Daemon disconnected`);
    daemonWS = null;
  });
});

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) { process.stdout.write("you> "); return; }
  if (!daemonWS || daemonWS.readyState !== WebSocket.OPEN) {
    console.log(`[SERVER] No daemon connected yet.`);
    process.stdout.write("you> ");
    return;
  }
  console.log(`[SERVER] >> agent:deliver ${AGENT_ID}: ${text}`);
  daemonWS.send(JSON.stringify({
    type: "agent:deliver",
    agentId: AGENT_ID,
    content: text,
  }));
});
rl.on("close", () => shutdown("stdin closed"));

function shutdown(reason) {
  console.log(`\n[SERVER] Shutting down (${reason})...`);
  try { daemonWS?.close(); } catch { }
  try { wss.close(); } catch { }
  try { rl.close(); } catch { }
  setTimeout(() => process.exit(0), 100).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
