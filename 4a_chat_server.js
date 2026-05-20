// study/4a_chat_server.js
// ============================================================
// QUESTION: How does zouk-daemon turn an agent into a chat
//           participant — not just a responder, but a thing
//           that reads history, sends messages, and gets woken
//           from idle when someone talks to it?
//
// INSIGHT:  The agent calls tools (send_message, read_history,
//           check_messages) provided by the chat-bridge MCP
//           server. Those tools call HTTP endpoints on THIS
//           server. The agent is participating in the platform
//           that manages it, through tools it didn't write.
//
// This is the PLATFORM SIDE:
//   WS  :9880  — one daemon connects, registers, receives
//                 agent:start / agent:deliver
//   HTTP:9881  — chat-bridge MCP tools call these endpoints
//                 (send_message, read_history, check_messages)
//   TUI        — multi-channel view showing messages + activity
//
// Lifecycle this script demonstrates:
//   1. Daemon connects, sends "ready".
//   2. Server sends agent:start with a wake message.
//   3. Agent processes it (we see activity flowing back).
//   4. Agent goes idle (turn_end → status "idle").
//   5. You type a message → server sends agent:deliver.
//   6. If the agent has exited (idle config cached on daemon
//      side), the deliver triggers a restart with --resume.
//
// ← THIS IS THE KEY INSIGHT: the agent doesn't know it died
//    and was resurrected. It just sees a new user message in
//    what feels like a continuous conversation. The daemon +
//    server together maintain the illusion of a persistent
//    participant.
//
// RUN: npx --prefix zouk-daemon tsx study/4a_chat_server.js
// ============================================================

import http from "http";
import readline from "readline";
import WebSocket, { WebSocketServer } from "ws";

const WS_PORT = 9880;
const HTTP_PORT = 9881;
const AGENT_ID = "agent-alice-001";

// ─── chat state (the "platform") ───

const channels = {
    general: [],
    random: [],
};

const undelivered = [];

function addMessage(channel, msg) {
    const entry = {
        message_id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        channel_name: channel,
        channel_type: "channel",
        sender_name: msg.sender_name || "unknown",
        sender_type: msg.sender_type || "human",
        content: msg.content,
        timestamp: new Date().toISOString(),
    };
    if (!channels[channel]) channels[channel] = [];
    channels[channel].push(entry);
    return entry;
}

const agentActivity = [];

// ─── HTTP: chat-bridge endpoints ───

const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${HTTP_PORT}`);

    // POST /internal/agent/:agentId/send
    if (req.method === "POST" && url.pathname.match(/^\/internal\/agent\/[^/]+\/send$/)) {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
            try {
                const { target, content } = JSON.parse(body);
                const channel = target.replace(/^#/, "");
                if (!channels[channel]) channels[channel] = [];
                const entry = addMessage(channel, {
                    sender_name: "alice",
                    sender_type: "agent",
                    content,
                });
                pushActivity("text", `→ #${channel}: ${content.slice(0, 80)}`);
                render();
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ messageId: entry.message_id }));
            } catch (e) {
                res.writeHead(500, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    // POST /internal/agent/:agentId/read_history
    if (req.method === "POST" && url.pathname.match(/^\/internal\/agent\/[^/]+\/read_history$/)) {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
            try {
                const { channel } = JSON.parse(body);
                const ch = channel.replace(/^#/, "");
                const msgs = (channels[ch] || []).slice(-20);
                pushActivity("tool_result", `read_history(#${ch}) → ${msgs.length} msgs`);
                render();
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ messages: msgs }));
            } catch (e) {
                res.writeHead(500, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    // POST /internal/agent/:agentId/check_messages
    if (req.method === "POST" && url.pathname.match(/^\/internal\/agent\/[^/]+\/check_messages$/)) {
        pushActivity("tool_result", `check_messages → ${undelivered.length} pending`);
        render();
        const msgs = undelivered.splice(0, undelivered.length);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ messages: msgs }));
        return;
    }

    res.writeHead(404);
    res.end();
});

httpServer.listen(HTTP_PORT);

// ─── WSS: daemon connection ───
const wss = new WebSocketServer({ port: WS_PORT });
let daemonWS = null;
let agentStatus = "offline";

wss.on("connection", (ws) => {
    daemonWS = ws;
    render();

    ws.on("message", (data) => {
        const msg = JSON.parse(data.toString());

        if (msg.type === "ready") {
            console.error(`[SERVER] Daemon ready: ${msg.hostname}`);
            agentStatus = "starting";

            addMessage("general", {
                sender_name: "richard",
                sender_type: "human",
                content: "Hey Alice, welcome to the team! Can you introduce yourself and check out #random?",
            });

            setTimeout(() => {
                const wake = channels.general[channels.general.length - 1];
                ws.send(JSON.stringify({
                    type: "agent:start",
                    agentId: AGENT_ID,
                    config: {
                        name: "alice",
                        runtime: "claude",
                        model: "sonnet",
                        serverUrl: `http://localhost:${HTTP_PORT}`,
                    },
                    wakeMessage: wake,
                }));
                pushActivity("system", "agent:start sent");
                render();
            }, 300);
        }

        if (msg.type === "agent:status") {
            agentStatus = msg.status;
            pushActivity("system", `status → ${msg.status}`);
            render();
        }

        if (msg.type === "agent:session") {
            pushActivity("system", `session = ${msg.sessionId?.slice(0, 12)}…`);
            render();
        }

        if (msg.type === "agent:activity") {
            for (const entry of msg.entries || []) {
                if (entry.kind === "text") {
                    pushActivity("text", entry.text?.slice(0, 100));
                } else if (entry.kind === "tool_start") {
                    const name = (entry.toolName || "").replace(/^mcp__chat__/, "");
                    pushActivity("tool_call", `${name}(${JSON.stringify(entry.toolInput || {}).slice(0, 60)})`);
                } else if (entry.kind === "thinking") {
                    pushActivity("thinking", entry.text?.slice(0, 80));
                } else if (entry.kind === "status") {
                    // don't double-log status entries
                }
            }
            render();
        }
    });

    ws.on("close", () => {
        daemonWS = null;
        agentStatus = "disconnected";
        render();
    });
});

function pushActivity(kind, text) {
    agentActivity.push({ kind, text, t: Date.now() });
    if (agentActivity.length > 50) agentActivity.shift();
}

// ─── stdin: you are "richard" typing in #general ───
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.on("line", (line) => {
    const text = line.trim();
    if (!text) return;

    let channel = "general";
    let content = text;

    if (text.startsWith("#random ")) {
        channel = "random";
        content = text.slice(8);
    }

    const entry = addMessage(channel, {
        sender_name: "richard",
        sender_type: "human",
        content,
    });

    if (!daemonWS || daemonWS.readyState !== WebSocket.OPEN) {
        console.error("[SERVER] No daemon connected");
        return;
    }

    daemonWS.send(JSON.stringify({
        type: "agent:deliver",
        agentId: AGENT_ID,
        seq: Date.now(),
        message: entry,
    }));

    pushActivity("system", `deliver → "${content.slice(0, 60)}"`);
    render();
});
rl.on("close", () => shutdown("stdin closed"));

// ─── TUI ───
const ALT = "\x1b[?1049h";
const ALT_OFF = "\x1b[?1049l";
const HIDE = "\x1b[?25l";
const SHOW = "\x1b[?25h";
const HOME = "\x1b[H\x1b[2J";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const RST = "\x1b[0m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const RED = "\x1b[31m";

process.stdout.write(ALT + HIDE);

const COL_W = 36;

function statusColor(s) {
    if (s === "active" || s === "busy") return GREEN;
    if (s === "idle" || s === "online") return CYAN;
    if (s === "starting") return YELLOW;
    return RED;
}

function fmtMsg(m) {
    const who = m.sender_type === "agent" ? `${CYAN}@${m.sender_name}${RST}` : `@${m.sender_name}`;
    return `${who}: ${m.content.slice(0, COL_W - 10)}`;
}

function fmtActivity(e) {
    if (e.kind === "text") return `💬 ${(e.text || "").replace(/\s+/g, " ").slice(0, COL_W - 3)}`;
    if (e.kind === "tool_call") return `🔧 ${(e.text || "").slice(0, COL_W - 3)}`;
    if (e.kind === "tool_result") return `📋 ${(e.text || "").slice(0, COL_W - 3)}`;
    if (e.kind === "thinking") return `💭 ${(e.text || "").replace(/\s+/g, " ").slice(0, COL_W - 3)}`;
    if (e.kind === "system") return `${DIM}• ${(e.text || "").slice(0, COL_W - 5)}${RST}`;
    return `· ${e.kind}`;
}

function pad(str, w) {
    const plain = str.replace(/\x1b\[[0-9;]*m/g, "");
    const p = Math.max(0, w - [...plain].length);
    return str + " ".repeat(p);
}

function render() {
    const out = [HOME];
    const sc = statusColor(agentStatus);
    out.push(`${YELLOW}${BOLD}─── Chat Platform Study ───${RST}  agent: ${sc}${agentStatus}${RST}  ${DIM}WS:${WS_PORT} HTTP:${HTTP_PORT}${RST}\n`);
    out.push(`${DIM}Type a message as @richard in #general. Prefix with "#random " for #random.${RST}\n\n`);

    const genMsgs = (channels.general || []).slice(-15).map(fmtMsg);
    const rndMsgs = (channels.random || []).slice(-15).map(fmtMsg);
    const actMsgs = agentActivity.slice(-15).map(fmtActivity);

    const colGen = [`${BOLD}#general${RST}`, `${DIM}${"─".repeat(COL_W)}${RST}`, ...genMsgs];
    const colRnd = [`${BOLD}#random${RST}`, `${DIM}${"─".repeat(COL_W)}${RST}`, ...rndMsgs];
    const colAct = [`${BOLD}Agent Activity${RST}`, `${DIM}${"─".repeat(COL_W)}${RST}`, ...actMsgs];

    const rows = Math.max(colGen.length, colRnd.length, colAct.length, 4);
    for (let i = 0; i < rows; i++) {
        const g = pad(colGen[i] || "", COL_W);
        const r = pad(colRnd[i] || "", COL_W);
        const a = colAct[i] || "";
        out.push(`${g} │ ${r} │ ${a}\n`);
    }

    out.push(`\n${DIM}richard> ${RST}`);
    process.stdout.write(out.join(""));
}

render();

function shutdown(reason) {
    process.stdout.write(SHOW + ALT_OFF);
    console.error(`\n[SERVER] Shutting down (${reason})`);
    try { wss.close(); } catch { }
    try { httpServer.close(); } catch { }
    try { rl.close(); } catch { }
    process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
