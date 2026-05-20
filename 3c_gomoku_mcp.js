// study/3c_gomoku_mcp.js
// ============================================================
// MCP stdio server exposing Gomoku tools to the Claude agent.
// Spawned by 3b_gomoku_daemon.js as a claude --mcp-config child.
//
// Tools:
//   view_board()         — GET  <server>/board
//   place_stone(x, y)    — POST <server>/move  { color, x, y }
//
// Env:
//   GOMOKU_SERVER  (default http://localhost:9879)
//   GOMOKU_COLOR   ("black" | "white") — injected into place_stone
// ============================================================

import { stdin, stdout, stderr } from "process";

const GAME_SERVER = process.env.GOMOKU_SERVER || "http://localhost:9879";
const COLOR = process.env.GOMOKU_COLOR;

const log = (msg) => stderr.write(`[MCP-${COLOR}] ${msg}\n`);

const tools = [
  {
    name: "view_board",
    description:
      "Get the current Gomoku board (15x15 ASCII), whose turn it is, and the last move. Always call this BEFORE place_stone so you can see the position.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "place_stone",
    description:
      `Place YOUR stone (${COLOR}) at coordinates (x, y). x = column 0..14, y = row 0..14. Server rejects the call if the cell is occupied, out of bounds, or it's not your turn.`,
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "integer", description: "Column 0..14" },
        y: { type: "integer", description: "Row 0..14" },
      },
      required: ["x", "y"],
    },
  },
];

async function runTool(name, args) {
  if (name === "view_board") {
    const res = await fetch(`${GAME_SERVER}/board`);
    const d = await res.json();
    const last = d.lastMove ? `${d.lastMove.color} @ (${d.lastMove.x}, ${d.lastMove.y})` : "none";
    const winLine = d.winner ? `\n🏆 Winner: ${d.winner}` : "";
    return `Turn: ${d.turn}  (you are ${COLOR})\nMoves played: ${d.moveCount}\nLast move: ${last}${winLine}\n\n${d.board}\n\nLegend: ● black, ○ white, · empty.`;
  }
  if (name === "place_stone") {
    const res = await fetch(`${GAME_SERVER}/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ color: COLOR, x: args.x, y: args.y }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || "move rejected");
    if (d.winner) return `You placed ${COLOR} at (${args.x}, ${args.y}) and WON! 🏆`;
    return `Placed ${COLOR} at (${args.x}, ${args.y}). Move ${d.moveCount}. Next: ${d.turn}.`;
  }
  throw new Error(`unknown tool: ${name}`);
}

async function handle(req) {
  if (req.method === "initialize") {
    return {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: `gomoku-${COLOR}`, version: "0.0.1" },
    };
  }
  if (req.method === "tools/list") return { tools };
  if (req.method === "tools/call") {
    const { name, arguments: args } = req.params || {};
    log(`call ${name}(${JSON.stringify(args)})`);
    try {
      const text = await runTool(name, args || {});
      return { content: [{ type: "text", text }] };
    } catch (err) {
      log(`error ${err.message}`);
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
  return null;
}

let buf = "";
stdin.on("data", async (chunk) => {
  buf += chunk.toString();
  const lines = buf.split("\n");
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    if (req.id === undefined) continue;
    try {
      const result = await handle(req);
      if (result === null) {
        stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } }) + "\n");
      } else {
        stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
      }
    } catch (err) {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: err.message } }) + "\n");
    }
  }
});

log("ready");
