// study/3b_gomoku_daemon.js
// ============================================================
// Gomoku agent daemon. One instance = one agent = one color.
//
// On start:
//   - Connect WS to game server, register as <color>.
//   - Spawn claude with --append-system-prompt (gomoku rules + color)
//     and --mcp-config pointing at 3c_gomoku_mcp.js (board + move tools).
//
// While running:
//   - `your_turn` from server  →  write "Make your move." to claude stdin.
//   - `game_over` from server  →  tell claude to acknowledge, then exit.
//   - assistant text / tool_use events  →  forward as activity to server.
//
// USAGE: npx --prefix zouk-daemon tsx study/3b_gomoku_daemon.js <black|white>
// ============================================================

import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import WebSocket from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const COLOR = process.argv[2];
if (!["black", "white"].includes(COLOR)) {
  console.error("Usage: tsx 3b_gomoku_daemon.js <black|white>");
  process.exit(1);
}

const WS_URL = "ws://localhost:9878";
const HTTP_URL = "http://localhost:9879";
const MCP_PATH = path.join(__dirname, "3c_gomoku_mcp.js");

// ─── system prompt ───
const SYSTEM_PROMPT = `You are an AI playing Gomoku (五子棋) on a 15x15 board. Your color is ${COLOR.toUpperCase()}.

RULES
- Black moves first, then players alternate.
- On your turn, place one stone on an empty intersection.
- First to form an unbroken line of 5 stones (horizontal, vertical, or diagonal) wins.
- Coordinates: x = column 0..14 (left to right), y = row 0..14 (top to bottom).

TOOLS (mcp__gomoku__*)
- view_board() → returns ASCII board, whose turn, last move.
- place_stone(x, y) → places YOUR (${COLOR}) stone; server validates.

BEHAVIOR
- When the user message is exactly "Make your move.", you MUST:
    1. Call view_board() to see the current position.
    2. Decide in one short sentence where to play and why (block / extend / center).
    3. Call place_stone(x, y) EXACTLY ONCE with integer coordinates.
  Do NOT ask the user anything. Do NOT skip the move.
- For any other user message, answer briefly (≤1 sentence).
- Never call place_stone more than once per turn.

STRATEGY HINTS
- Opening: play near the center (7,7) or adjacent.
- Offense: build open threes → open fours → five.
- Defense: if the opponent has an open three or any four, block it immediately.
- Always sanity-check coordinates against the board you just viewed.`;

// ─── write temp mcp config ───
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `gomoku-${COLOR}-`));
const mcpCfg = path.join(tmpDir, "mcp.json");
fs.writeFileSync(mcpCfg, JSON.stringify({
  mcpServers: {
    gomoku: {
      command: "node",
      args: [MCP_PATH],
      env: { GOMOKU_COLOR: COLOR, GOMOKU_SERVER: HTTP_URL },
    },
  },
}, null, 2));

const CLAUDE_ARGS = [
  "--dangerously-skip-permissions",
  "--verbose",
  "--output-format", "stream-json",
  "--input-format", "stream-json",
  "--model", "sonnet",
  "--mcp-config", mcpCfg,
  "--append-system-prompt", SYSTEM_PROMPT,
];
const baseEnv = { ...process.env, FORCE_COLOR: "0" };
delete baseEnv.CLAUDECODE;

const logPrefix = `[${COLOR}]`;
console.log(`${logPrefix} Connecting to ${WS_URL} ...`);

const ws = new WebSocket(WS_URL);
let proc = null;
let buf = "";
let gameOver = false;

ws.on("open", () => {
  console.log(`${logPrefix} Registering`);
  ws.send(JSON.stringify({ type: "register", color: COLOR }));
  spawnClaude();
});

function spawnClaude() {
  console.log(`${logPrefix} Spawning claude`);
  proc = spawn("claude", CLAUDE_ARGS, { stdio: ["pipe", "pipe", "pipe"], env: baseEnv });

  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try { handleStreamEvent(JSON.parse(line)); } catch { }
    }
  });

  proc.stderr.on("data", (d) => {
    const s = d.toString().trim();
    if (s) console.error(`${logPrefix}:stderr ${s.slice(0, 200)}`);
  });

  proc.on("exit", (code) => {
    console.log(`${logPrefix} claude exited (code=${code})`);
    if (!gameOver) shutdown("claude exited");
  });
}

function handleStreamEvent(ev) {
  if (ev.type === "system" && ev.subtype === "init") {
    console.log(`${logPrefix} claude ready, session=${ev.session_id?.slice(0, 8)}`);
    return;
  }
  if (ev.type === "assistant") {
    for (const block of ev.message?.content || []) {
      if (block.type === "text" && block.text) {
        sendActivity({ kind: "text", text: block.text });
      } else if (block.type === "tool_use") {
        sendActivity({ kind: "tool_start", toolName: block.name, toolInput: block.input });
      } else if (block.type === "thinking") {
        sendActivity({ kind: "thinking", text: block.thinking || block.text });
      }
    }
  }
}

function sendActivity(entry) {
  try { ws.send(JSON.stringify({ type: "activity", entry })); } catch { }
}

ws.on("message", (data) => {
  let msg;
  try { msg = JSON.parse(data.toString()); } catch { return; }

  if (msg.type === "your_turn") {
    console.log(`${logPrefix} >> your_turn received, nudging claude`);
    writeUser("Make your move.");
  }
  if (msg.type === "game_over") {
    console.log(`${logPrefix} >> game_over (winner=${msg.winner})`);
    gameOver = true;
    const text = msg.winner === COLOR
      ? `The game is over and you won. Reply with one short celebratory sentence, no tools.`
      : `The game is over and ${msg.winner} won. Reply with one short gracious sentence, no tools.`;
    writeUser(text);
    setTimeout(() => shutdown("game_over"), 8000);
  }
  if (msg.type === "error") {
    console.error(`${logPrefix} server error: ${msg.message}`);
  }
});

function writeUser(text) {
  if (!proc) return;
  const m = { type: "user", message: { role: "user", content: [{ type: "text", text }] } };
  proc.stdin.write(JSON.stringify(m) + "\n");
}

ws.on("close", () => {
  console.log(`${logPrefix} ws closed`);
  if (!gameOver) shutdown("ws closed");
});

ws.on("error", (err) => {
  console.error(`${logPrefix} ws error: ${err.message}`);
});

function shutdown(reason) {
  console.log(`${logPrefix} shutting down (${reason})`);
  try { proc?.kill(); } catch { }
  try { ws.close(); } catch { }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
  setTimeout(() => process.exit(0), 200).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
