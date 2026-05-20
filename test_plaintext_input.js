import { spawn } from "child_process";

const cwd = process.argv[2] || process.cwd();
const model = "sonnet";

const CLAUDE_ARGS = [
  "--dangerously-skip-permissions",
  "--verbose",
  "--output-format", "stream-json",
  "--model", model,
];

const baseEnv = { ...process.env, FORCE_COLOR: "0" };
delete baseEnv.CLAUDECODE;

const log = (tag, msg) => console.error(`\x1b[90m[${new Date().toISOString().slice(11, 23)}]\x1b[0m ${tag} ${msg}`);

let proc = null;
let sessionId = null;
let buf = "";
let turnCount = 0;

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
        if (ev.type === "system" && ev.subtype === "init") {
          sessionId = ev.session_id;
          log("\x1b[32m[init]\x1b[0m", "sid=" + sessionId);
        } else if (ev.type === "assistant") {
          for (const block of ev.message?.content || []) {
            if (block.type === "text") process.stdout.write(block.text);
          }
        } else if (ev.type === "result") {
          turnCount++;
          if (ev.session_id) sessionId = ev.session_id;
          log("\x1b[36m[turn_end]\x1b[0m", "turn #" + turnCount + " stop=" + ev.stop_reason);
        }
      } catch { }
    }
  });
  childProc.stderr.on("data", (d) => process.stderr.write("\x1b[33m[stderr]\x1b[0m " + d));
  childProc.on("exit", (code, signal) => {
    log("\x1b[31m[exit]\x1b[0m", "code=" + code + " signal=" + signal);
  });
}

function spawnClaude() {
  return spawn("claude", CLAUDE_ARGS, { cwd, stdio: ["pipe", "pipe", "pipe"], env: baseEnv });
}

function sendPlainText(text) {
  log("\x1b[35m[send-plain]\x1b[0m", '"' + text + '"');
  proc.stdin.write(text + "\n");
}

function gracefulStop(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) { resolve(); return; }
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 5000);
    child.on("exit", () => { clearTimeout(timer); resolve(); });
    child.stdin.end();
  });
}

proc = spawnClaude();
attachProcessHandlers(proc);

log("\x1b[1m[test]\x1b[0m", "plain text mode: writing message then closing stdin (one-shot)...");
sendPlainText("Hello. Reply with exactly: PLAIN_TEXT_WORKS");
// proc.stdin.end();

proc.on("exit", () => {
  log("\x1b[1m[test]\x1b[0m", "total turns: " + turnCount);
  log("\x1b[1m[test]\x1b[0m", "session: " + sessionId);
  if (turnCount > 0) {
    log("\x1b[1;32m[result]\x1b[0m", "PLAIN TEXT INPUT WORKS (one-shot mode)");
  } else {
    log("\x1b[1;31m[result]\x1b[0m", "NO RESPONSE - plain text not supported in pipe mode?");
  }
  process.exit(0);
});
