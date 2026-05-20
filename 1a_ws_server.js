// study/1a_ws_server.js
// ============================================================
// NO-AGENT SIDE (server). Waits for a daemon to connect, forwards
// prompts typed on stdin, and logs activity the daemon pushes back
// (assistant text, tool calls, turn completion).
//
// PAIR: study/1b_ws_daemon.js
// RUN:  npx --prefix zouk-daemon tsx study/1a_ws_server.js
//       (then in another terminal: npx --prefix zouk-daemon tsx study/1b_ws_daemon.js)
// ============================================================

import readline from "readline";
import WebSocket, { WebSocketServer } from "ws";

const PORT = 9876;

const wss = new WebSocketServer({ port: PORT });
console.log(`[SERVER] Listening on ws://localhost:${PORT}`);
console.log(`[SERVER] Waiting for a daemon (agent-side) to connect...`);
console.log(`[SERVER] Start the daemon with:  npx --prefix zouk-daemon tsx study/1b_ws_daemon.js\n`);

let serverSocket = null;
let currentTurnText = "";

wss.on("connection", (ws) => {
  console.log(`[SERVER] Daemon connected! Type a prompt + Enter to send.`);
  process.stdout.write("you> ");
  serverSocket = ws;

  ws.on("message", (data) => { // critical
    const ev = JSON.parse(data.toString());

    if (ev.type === "assistant") {
      for (const block of ev.message?.content || []) {
        if (block.type === "text" && block.text) {
          currentTurnText += block.text;
        } else if (block.type === "tool_use") {
          const input = JSON.stringify(block.input || {}).slice(0, 160);
          console.log(`\n[TOOL_CALL] ${block.name}(${input})`);
        }
      }
    }

    if (ev.type === "result") {
      console.log(`\n[SERVER] << turn done: "${currentTurnText}"`);
      currentTurnText = "";
      process.stdout.write("you> ");
    }
  });

  ws.on("close", () => {
    console.log(`[SERVER] Daemon disconnected`);
    serverSocket = null;
  });
});

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) { process.stdout.write("you> "); return; }
  if (!serverSocket || serverSocket.readyState !== WebSocket.OPEN) {
    console.log(`[SERVER] No daemon connected yet — waiting...`);
    process.stdout.write("you> ");
    return;
  }
  console.log(`[SERVER] >> ${text}`);
  serverSocket.send(text); // critical, send to agent daemon
});
rl.on("close", () => shutdown("stdin closed"));

function shutdown(reason) {
  console.log(`\n[SERVER] Shutting down (${reason})...`);
  try { serverSocket?.close(); } catch { }
  try { wss.close(); } catch { }
  try { rl.close(); } catch { }
  setTimeout(() => process.exit(0), 100).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
