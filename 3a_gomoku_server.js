// study/3a_gomoku_server.js
// ============================================================
// GOMOKU (五子棋) game server.
//
//   WS  :9878  — agent daemons register as "black" or "white",
//                receive `your_turn`, stream activity back.
//   HTTP:9879  — MCP tools call GET /board and POST /move.
//   TUI        — full-screen: 15x15 board + two activity sidebars.
//
// Lifecycle:
//   1. Start this server.
//   2. Start two daemons (study/3b_gomoku_daemon.js black|white).
//   3. Once both register, server triggers black → white → ... until
//      one side gets 5-in-a-row.
//
// RUN:  npx --prefix zouk-daemon tsx study/3a_gomoku_server.js
// ============================================================

import http from "http";
import { WebSocketServer } from "ws";

const WS_PORT = 9878;
const HTTP_PORT = 9879;
const SIZE = 15;
const TURN_DELAY_MS = 800;

// ─── game state ───
const board = Array.from({ length: SIZE }, () => Array(SIZE).fill(null));
let turn = "black";
let winner = null;
const moveLog = [];

const agents = { black: null, white: null };
const activity = { black: [], white: [] };

function checkWin(x, y, color) {
  const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
  for (const [dx, dy] of dirs) {
    let count = 1;
    for (let s = 1; s < 5; s++) {
      const nx = x + dx * s, ny = y + dy * s;
      if (nx < 0 || nx >= SIZE || ny < 0 || ny >= SIZE || board[ny][nx] !== color) break;
      count++;
    }
    for (let s = 1; s < 5; s++) {
      const nx = x - dx * s, ny = y - dy * s;
      if (nx < 0 || nx >= SIZE || ny < 0 || ny >= SIZE || board[ny][nx] !== color) break;
      count++;
    }
    if (count >= 5) return true;
  }
  return false;
}

function boardAscii() {
  // Column header + rows with stones: · empty, ● black, ○ white
  const header = "    " + Array.from({ length: SIZE }, (_, i) => String(i).padStart(2, " ")).join("");
  const rows = [];
  for (let y = 0; y < SIZE; y++) {
    let row = String(y).padStart(2, " ") + " ";
    for (let x = 0; x < SIZE; x++) {
      const c = board[y][x];
      row += " " + (c === "black" ? "●" : c === "white" ? "○" : "·");
    }
    rows.push(row);
  }
  return [header, ...rows].join("\n");
}

// ─── HTTP: MCP tool endpoints ───
const httpServer = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/board") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      board: boardAscii(),
      turn,
      winner,
      lastMove: moveLog[moveLog.length - 1] || null,
      moveCount: moveLog.length,
    }));
    return;
  }
  if (req.method === "POST" && req.url === "/move") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        const { color, x, y } = JSON.parse(body);
        if (winner) return sendErr(res, 400, "game already over");
        if (color !== turn) return sendErr(res, 400, `not ${color}'s turn (it is ${turn}'s turn)`);
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= SIZE || y < 0 || y >= SIZE) {
          return sendErr(res, 400, `coordinates out of range (0..${SIZE - 1})`);
        }
        if (board[y][x] !== null) return sendErr(res, 400, `cell (${x},${y}) already occupied by ${board[y][x]}`);
        board[y][x] = color;
        moveLog.push({ color, x, y });
        const won = checkWin(x, y, color);
        if (won) winner = color;
        else turn = turn === "black" ? "white" : "black";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, winner, turn, moveCount: moveLog.length }));
        render();
        if (winner) {
          broadcast({ type: "game_over", winner });
        } else {
          setTimeout(triggerTurn, TURN_DELAY_MS);
        }
      } catch (e) {
        sendErr(res, 500, e.message);
      }
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

function sendErr(res, code, message) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: message }));
}

httpServer.listen(HTTP_PORT);

// ─── WSS: agent daemons ───
const wss = new WebSocketServer({ port: WS_PORT });

wss.on("connection", (ws) => {
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.type === "register") {
      if (!["black", "white"].includes(msg.color)) return;
      if (agents[msg.color]) {
        ws.send(JSON.stringify({ type: "error", message: `${msg.color} already taken` }));
        return;
      }
      agents[msg.color] = ws;
      pushActivity(msg.color, { kind: "system", text: `registered` });
      render();
      if (agents.black && agents.white) {
        setTimeout(triggerTurn, TURN_DELAY_MS);
      }
    }
    if (msg.type === "activity") {
      const color = Object.entries(agents).find(([, w]) => w === ws)?.[0];
      if (!color) return;
      pushActivity(color, msg.entry); // critical line: do stuff
      render();
    }
  });

  ws.on("close", () => {
    for (const c of ["black", "white"]) {
      if (agents[c] === ws) {
        agents[c] = null;
        pushActivity(c, { kind: "system", text: "disconnected" });
      }
    }
    render();
  });
});

function pushActivity(color, entry) {
  activity[color].push({ ...entry, t: Date.now() });
  if (activity[color].length > 100) activity[color].shift();
}

function broadcast(msg) {
  for (const ws of Object.values(agents)) {
    if (ws) try { ws.send(JSON.stringify(msg)); } catch { }
  }
}

function triggerTurn() {
  if (winner) return;
  const ws = agents[turn];
  if (!ws) return;
  try { ws.send(JSON.stringify({ type: "your_turn", color: turn })); } catch { } // critical line: notify agent daemon of turn
  pushActivity(turn, { kind: "system", text: "⏰ your turn" });
  render();
}

// ─── TUI ───
const ALT_SCREEN_ON = "\x1b[?1049h";
const ALT_SCREEN_OFF = "\x1b[?1049l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const CLEAR_HOME = "\x1b[H\x1b[2J";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";
const FG_BLACK = "\x1b[38;5;244m";
const FG_WHITE = "\x1b[38;5;231m";
const FG_YELLOW = "\x1b[33m";
const FG_GREEN = "\x1b[32m";

process.stdout.write(ALT_SCREEN_ON + HIDE_CURSOR);

const SIDE_WIDTH = 30;

function formatEntry(e) {
  if (e.kind === "text") return "💬 " + (e.text || "").replace(/\s+/g, " ").slice(0, SIDE_WIDTH - 3);
  if (e.kind === "tool_start") {
    const input = JSON.stringify(e.toolInput || {});
    const name = (e.toolName || "").replace(/^mcp__[^_]+__/, "");
    return "🔧 " + (name + input).slice(0, SIDE_WIDTH - 3);
  }
  if (e.kind === "thinking") return "💭 " + (e.text || "").replace(/\s+/g, " ").slice(0, SIDE_WIDTH - 3);
  if (e.kind === "system") return DIM + "• " + (e.text || "").slice(0, SIDE_WIDTH - 5) + RESET;
  return "· " + (e.kind || "");
}

function renderSide(color, label) {
  const lines = [BOLD + label + RESET, DIM + "─".repeat(SIDE_WIDTH) + RESET];
  const items = activity[color].slice(-SIZE); // show as many as board rows
  for (const e of items) lines.push(formatEntry(e));
  return lines;
}

function padAnsi(str, width) {
  // crude: strip ANSI for length calc
  const plain = str.replace(/\x1b\[[0-9;]*m/g, "");
  const pad = Math.max(0, width - [...plain].length);
  return str + " ".repeat(pad);
}

function render() {
  const out = [CLEAR_HOME];
  const status = winner
    ? `${FG_GREEN}${BOLD}🏆 ${winner.toUpperCase()} WINS${RESET}`
    : `${BOLD}turn:${RESET} ${turn === "black" ? FG_BLACK + "● black" : FG_WHITE + "○ white"}${RESET}`;
  out.push(`${FG_YELLOW}${BOLD}─── 五子棋 GOMOKU ───${RESET}  ${status}  ${DIM}moves: ${moveLog.length}${RESET}\n\n`);

  const boardLines = boardAscii().split("\n");
  const blackLines = renderSide("black", "● BLACK");
  const whiteLines = renderSide("white", "○ WHITE");

  const rows = Math.max(boardLines.length, blackLines.length, whiteLines.length);
  const boardWidth = 4 + SIZE * 2;
  for (let i = 0; i < rows; i++) {
    const b = padAnsi(boardLines[i] || "", boardWidth);
    const bl = padAnsi(blackLines[i] || "", SIDE_WIDTH);
    const wh = whiteLines[i] || "";
    out.push(`${b}  │  ${bl}  │  ${wh}\n`);
  }
  out.push(`\n${DIM}Ctrl-C to quit.${RESET}\n`);
  process.stdout.write(out.join(""));
}

render();

function shutdown() {
  process.stdout.write(SHOW_CURSOR + ALT_SCREEN_OFF);
  try { wss.close(); } catch { }
  try { httpServer.close(); } catch { }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
