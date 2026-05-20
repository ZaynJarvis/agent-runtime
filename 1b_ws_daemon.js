// study/1b_ws_daemon.js
// ============================================================
// WITH-AGENT SIDE (daemon). Connects to the server as a WS client,
// spawns a real Claude process, pipes server-sent prompts into
// Claude stdin, and forwards Claude's stream-json events up over WS.
//
// PAIR: study/1a_ws_server.js  (start that first)
// RUN:  npx --prefix zouk-daemon tsx study/1b_ws_daemon.js
// ============================================================

import { spawn } from "child_process";
import WebSocket from "ws";

const PORT = 9876;
const model = "sonnet";

const CLAUDE_ARGS = [
  "--dangerously-skip-permissions",
  "--verbose",
  "--output-format", "stream-json",
  "--input-format", "stream-json",
  "--model", model,
];
const baseEnv = { ...process.env, FORCE_COLOR: "0" };
delete baseEnv.CLAUDECODE;

console.log(`[DAEMON] Connecting to ws://localhost:${PORT} ...`);
const ws = new WebSocket(`ws://localhost:${PORT}`);
let proc = null;

ws.on("open", () => {
  console.log(`[DAEMON] Connected. Spawning Claude...`);

  proc = spawn("claude", CLAUDE_ARGS, {
    cwd: process.cwd(),
    stdio: ["pipe", "pipe", "pipe"],
    env: baseEnv,
  });

  let buf = "";

  // ─── Claude stdout → WS (activities flow UP to the server) ───
  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.type === "system" && ev.subtype === "init") {
          console.log(`[DAEMON] Session started: ${ev.session_id}`);
        } else if (ev.type === "assistant") {
          const text = (ev.message?.content || [])
            .filter(b => b.type === "text")
            .map(b => b.text)
            .join("");
          if (text) console.log(`[CLAUDE] ${text.slice(0, 120)}`);
        } else if (ev.type === "result") {
          console.log(`[DAEMON] Turn complete (stop=${ev.stop_reason})`);
        }
        ws.send(JSON.stringify(ev));
      } catch { }
    }
  });

  proc.stderr.on("data", (d) => {
    const s = d.toString().trim();
    if (s) console.log(`[CLAUDE:stderr] ${s.slice(0, 200)}`);
  });

  proc.on("exit", (code, signal) => {
    console.log(`[DAEMON] Claude exited (code=${code} signal=${signal})`);
    shutdown("claude exited");
  });
});

// ─── WS → Claude stdin (prompts flow DOWN from the server) ───
ws.on("message", (data) => {
  const raw = data.toString();
  console.log(`[DAEMON] << prompt from server: ${raw.slice(0, 120)}`);

  if (!proc) return;

  let parsed;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }

  if (parsed && parsed.type === "user") {
    proc.stdin.write(raw + "\n");
  } else {
    const msg = { type: "user", message: { role: "user", content: [{ type: "text", text: raw }] } };
    proc.stdin.write(JSON.stringify(msg) + "\n");
  }
});

ws.on("close", () => {
  console.log(`[DAEMON] Disconnected from server.`);
  try { proc?.stdin.end(); } catch { }
});

ws.on("error", (err) => {
  console.log(`[DAEMON] WS error: ${err.message}`);
});

function shutdown(reason) {
  console.log(`\n[DAEMON] Shutting down (${reason})...`);
  try { ws.close(); } catch { }
  try { proc?.kill(); } catch { }
  setTimeout(() => process.exit(0), 100).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
