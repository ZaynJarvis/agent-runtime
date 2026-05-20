// study/4c_chat_bridge_mcp.js
// ============================================================
// MCP stdio server that gives Claude "chat platform" tools.
// Spawned by 4b_chat_daemon.js as a claude --mcp-config child.
//
// QUESTION: How does the chat-bridge pattern differ from the
//           gomoku MCP server (3c)?
//
// INSIGHT:  In 3c, the MCP server gave Claude tools to interact
//           with a game. Here, the MCP server gives Claude tools
//           to interact with the PLATFORM THAT HOSTS IT.
//
//           Claude calls send_message → this MCP server calls
//           the platform's HTTP API → the platform stores the
//           message and broadcasts it.
//
//           The agent is a first-class participant in the system
//           that spawned it. It didn't write these tools. It
//           didn't configure this server. The daemon injected
//           the chat-bridge at spawn time. From Claude's
//           perspective, it simply has tools called send_message,
//           read_history, and check_messages.
//
// ← THIS IS THE KEY INSIGHT: the recursive structure. The
//    platform spawns the agent. The agent uses tools. The tools
//    call back to the platform. The agent doesn't know this
//    loop exists — it just sees tools with names like
//    "send_message" that happen to work.
//
// Tools:
//   send_message(target, content)  — POST /internal/agent/:id/send
//   read_history(channel)          — POST /internal/agent/:id/read_history
//   check_messages()               — POST /internal/agent/:id/check_messages
//
// Env:
//   CHAT_AGENT_ID     (e.g. "agent-alice-001")
//   CHAT_SERVER_URL   (e.g. "http://localhost:9881")
// ============================================================

import { stdin, stdout, stderr } from "process";

const AGENT_ID = process.env.CHAT_AGENT_ID || "unknown";
const SERVER_URL = process.env.CHAT_SERVER_URL || "http://localhost:9881";

const log = (msg) => stderr.write(`[MCP-chat-${AGENT_ID}] ${msg}\n`);

const tools = [
  {
    name: "send_message",
    description:
      "Send a message to a channel. Use '#general' or '#random' as the target.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Channel target, e.g. '#general', '#random'",
        },
        content: {
          type: "string",
          description: "The message content to send",
        },
      },
      required: ["target", "content"],
    },
  },
  {
    name: "read_history",
    description:
      "Read recent message history from a channel. Returns the last 20 messages.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description: "Channel to read, e.g. '#general', '#random'",
        },
      },
      required: ["channel"],
    },
  },
  {
    name: "check_messages",
    description:
      "Check for any new messages that haven't been delivered to you yet.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
];

async function runTool(name, args) {
  if (name === "send_message") {
    log(`send_message(${args.target}, "${args.content?.slice(0, 40)}…")`);
    const res = await fetch(`${SERVER_URL}/internal/agent/${AGENT_ID}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: args.target, content: args.content }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || "send failed");
    return `Message sent to ${args.target}. ID: ${d.messageId}`;
  }

  if (name === "read_history") {
    log(`read_history(${args.channel})`);
    const res = await fetch(`${SERVER_URL}/internal/agent/${AGENT_ID}/read_history`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel: args.channel }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || "read failed");
    const msgs = d.messages || [];
    if (msgs.length === 0) return `No messages in ${args.channel}.`;
    const formatted = msgs.map((m) => {
      const time = m.timestamp ? new Date(m.timestamp).toLocaleTimeString() : "";
      return `[${time}] @${m.sender_name}: ${m.content}`;
    }).join("\n");
    return `${msgs.length} messages in ${args.channel}:\n\n${formatted}`;
  }

  if (name === "check_messages") {
    log("check_messages()");
    const res = await fetch(`${SERVER_URL}/internal/agent/${AGENT_ID}/check_messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || "check failed");
    const msgs = d.messages || [];
    if (msgs.length === 0) return "No new messages.";
    const formatted = msgs.map((m) =>
      `[#${m.channel_name}] @${m.sender_name}: ${m.content}`
    ).join("\n");
    return `${msgs.length} new message(s):\n\n${formatted}`;
  }

  throw new Error(`unknown tool: ${name}`);
}

// ─── MCP stdio framing (same pattern as 3c) ───

async function handle(req) {
  if (req.method === "initialize") {
    return {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: `chat-bridge-${AGENT_ID}`, version: "0.0.1" },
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
      log(`error: ${err.message}`);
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
        stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        }) + "\n");
      } else {
        stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
      }
    } catch (err) {
      stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32000, message: err.message },
      }) + "\n");
    }
  }
});

log("ready");
