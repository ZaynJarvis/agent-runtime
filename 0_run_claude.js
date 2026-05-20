// run-claude.js — minimal wrapper with /new command
// stdin-end closes the pipe → claude sees EOF → graceful shutdown (fires SessionEnd hook)
/*
1. interactive
claude

2. one-shot
claude -p "hello, say hi back" --output-format stream-json --model sonnet

claude detect TTY for interactive mode, hence the cat | for experiment
send in plain text stdin
3. readin all stdin for one-off (actual useless, also tested in node)
cat | claude --dangerously-skip-permissions --verbose --output-format stream-json --model sonnet

4. the real fun: programmatic on claude cli; running on NDJSON (Newline Delimited JSON)
cat | claude --dangerously-skip-permissions --verbose --output-format stream-json --input-format stream-json --model sonnet | cat
{"type":"user","message":{"role":"user","content":[{"type":"text","text":"hello"}]}}

Why daemon uses stream-json for input: **for setting session_id**
*/
import { spawn } from "child_process";

const cwd = process.argv[2] || process.cwd();
const model = process.argv[3] || "sonnet";

const CLAUDE_ARGS = [
  "--dangerously-skip-permissions",
  "--verbose",
  "--output-format", "stream-json",
  "--input-format", "stream-json",
  "--model", model,
];

const baseEnv = { ...process.env, FORCE_COLOR: "0" };
delete baseEnv.CLAUDECODE;

let proc = null;
let sessionId = null;
let buf = "";

function attachProcessHandlers(childProc) {
  buf = "";
  childProc.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        // console.debug("\x1b[90m%s\x1b[0m", JSON.stringify(ev, null, 2));
        if (ev.type === "system" && ev.subtype === "init") {
          sessionId = ev.session_id;
          console.error(`\x1b[32m[session] ${sessionId}\x1b[0m`);
        } else if (ev.type === "assistant") {
          for (const block of ev.message?.content || []) {
            if (block.type === "text") process.stdout.write(block.text);
            if (block.type === "tool_use")
              console.error(`[tool_use] ${block.name}\n    ${JSON.stringify(block.input)}`);
          }
        } else if (ev.type === "result") {
          if (ev.session_id) sessionId = ev.session_id;
          console.error(`\n[turn_end] stop=${ev.stop_reason}`);
        }
      } catch { /* ignore */ }
    }
  });
  childProc.stderr.on("data", (d) => process.stderr.write(`\x1b[33m[stderr]\x1b[0m ${d}`));
  childProc.on("exit", (code, signal) => {
    console.error(`\x1b[31m[exit] code=${code} signal=${signal}\x1b[0m`);
  });
}

function spawnClaude() {
  return spawn("claude", CLAUDE_ARGS, { cwd, stdio: ["pipe", "pipe", "pipe"], env: baseEnv });
  /*
┌──────────────────┬─────────────────────────────────────────────────────────────────────────────────────────┐
│        值        │                                          含义                                            │
├──────────────────┼─────────────────────────────────────────────────────────────────────────────────────────┤
│ 'pipe'           │ 建管道，父进程能读写（proc.stdin 等是 Node stream）                                          │
├──────────────────┼─────────────────────────────────────────────────────────────────────────────────────────┤
│ 'inherit'        │ 直接继承父进程的 stdin/stdout/stderr，等于子进程和父进程共用终端                               │
├──────────────────┼─────────────────────────────────────────────────────────────────────────────────────────┤
│ 'ignore'         │ 丢弃（相当于 /dev/null）                                                                  │
├──────────────────┼─────────────────────────────────────────────────────────────────────────────────────────┤
│ 'ipc'            │ Node 专用，父子之间建一条 IPC 通道用 proc.send() 通信（只能用于 fork 出来的 Node 进程）          │
├──────────────────┼─────────────────────────────────────────────────────────────────────────────────────────┤
│ 一个 fd 数字      │ 直接用这个文件描述符                                                                        │
├──────────────────┼─────────────────────────────────────────────────────────────────────────────────────────┤
│ 一个 Stream 对象  │ 把子进程的这一路接到你给的 stream 上                                                         │
└──────────────────┴─────────────────────────────────────────────────────────────────────────────────────────┘
*/
}

function gracefulStop(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) { resolve(); return; }
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 5000);
    child.on("exit", () => { clearTimeout(timer); resolve(); });
    child.stdin.end();
  });
}

async function handleNew() {
  console.error(`\x1b[1m[/new] ending session ${sessionId}...\x1b[0m`);
  await gracefulStop(proc);
  sessionId = null;
  buf = "";
  proc = spawnClaude();
  attachProcessHandlers(proc);
  console.error(`\x1b[1m[/new] fresh session spawned\x1b[0m`);
}

function send(text) {
  const msg = { type: "user", message: { role: "user", content: [{ type: "text", text }] } };
  proc.stdin.write(JSON.stringify(msg) + "\n");
}

// ─── boot ───
proc = spawnClaude();
attachProcessHandlers(proc);
send("Hello. Say hi back in one sentence.");

process.stdin.setEncoding("utf8");
process.stdin.on("data", (line) => { // Enter Key usually triggers flush to stdin
  const text = line.trim();
  if (!text) return;
  if (text === "/new" || text === "/clear" || text === "/reset") {
    handleNew();
    return;
  }
  if (text === "/quit" || text === "/exit") {
    gracefulStop(proc).then(() => process.exit(0));
    return;
  }
  send(text);
});

// notes: 
// 1. stdin-end and sigterm both fire SessionEnd!
// 2. now /clear, /reset, /new are the same thing, stop current and spawn fresh session
// 3. claude process does not multiplex, claude --resume is a must (so plain text input is doable?)
// 4. unlikely to block, binds to /remote-control / MCP eco-system, but not impossible.