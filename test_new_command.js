/*
goto :99
run with `node ./study/test_new_command.js`
this is to check how session_end hook is triggered.
Method        | Exit         | SessionStart | SessionEnd | Reason
------------- | ------------ | ------------ | ---------- | ------
stdin-end     | code=0 sig=null | YES ✓        | YES ✓      | other
sigterm       | code=143 sig=null | YES ✓        | YES ✓      | other
sigint        | code=0 sig=null | YES ✓        | NO ✗       | -
kill          | code=null sig=SIGKILL | YES ✓        | NO ✗       | - // quit tested, same behavior
*/

import { spawn } from "child_process";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_FILE = resolve(__dirname, "hooks/session_lifecycle.log");
const METHODS = process.argv[2] ? [process.argv[2]] : ["stdin-end", "sigterm", "sigint", "kill"];
const cwd = resolve(__dirname, "..");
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

const log = (tag, msg) => console.error(`\x1b[90m[${new Date().toISOString().slice(11, 23)}]\x1b[0m ${tag} ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function clearLog() {
  writeFileSync(LOG_FILE, "");
}

function readLog() {
  if (!existsSync(LOG_FILE)) return [];
  return readFileSync(LOG_FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

function spawnClaude() {
  return spawn("claude", CLAUDE_ARGS, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: baseEnv,
  });
}

function waitForTurnEnd(child) {
  return new Promise((resolve) => {
    let buf = "";
    const onData = (chunk) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === "system" && ev.subtype === "init") {
            log("\x1b[32m[init]\x1b[0m", `sid=${ev.session_id}`);
          }
          if (ev.type === "result") {
            log("\x1b[36m[turn_end]\x1b[0m", `stop=${ev.stop_reason} sid=${ev.session_id}`);
            child.stdout.off("data", onData);
            resolve(ev.session_id);
          }
        } catch { }
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", () => { });
  });
}

function sendMsg(child, text, sessionId) {
  const msg = {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    ...(sessionId ? { session_id: sessionId } : {}),
  };
  child.stdin.write(JSON.stringify(msg) + "\n");
}

function terminate(child, method) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) { resolve({ alreadyDead: true }); return; }
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 8000);
    child.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    switch (method) {
      case "stdin-end": child.stdin.end(); break;
      case "sigterm": child.kill("SIGTERM"); break;
      case "sigint": child.kill("SIGINT"); break;
      case "kill": child.kill("SIGKILL"); break;
    }
  });
}

async function testMethod(method) {
  log("\x1b[1;35m[test]\x1b[0m", `\n======= Testing: ${method} =======`);
  clearLog();

  const child = spawnClaude();
  sendMsg(child, "Reply with exactly: PING");
  const sid = await waitForTurnEnd(child);

  await sleep(500);
  const logBefore = readLog();
  const startEvents = logBefore.filter((e) => e.event === "SessionStart" && e.session_id === sid);
  log("\x1b[33m[hook-check]\x1b[0m", `SessionStart hooks fired before kill: ${startEvents.length}`);

  log("\x1b[36m[terminate]\x1b[0m", `sending ${method}...`);
  const result = await terminate(child, method);
  log("\x1b[31m[exit]\x1b[0m", `code=${result.code} signal=${result.signal}`);

  await sleep(3000);

  const logAfter = readLog();
  const endEvents = logAfter.filter((e) => e.event === "SessionEnd" && e.session_id === sid);
  const allStartEvents = logAfter.filter((e) => e.event === "SessionStart");
  const allEndEvents = logAfter.filter((e) => e.event === "SessionEnd");

  log("\x1b[1;33m[result]\x1b[0m", `SessionStart hooks total: ${allStartEvents.length}`);
  log("\x1b[1;33m[result]\x1b[0m", `SessionEnd hooks total:   ${allEndEvents.length}`);
  log("\x1b[1;33m[result]\x1b[0m", `SessionEnd for our sid:   ${endEvents.length}`);
  if (endEvents.length > 0) {
    log("\x1b[1;32m[result]\x1b[0m", `SessionEnd FIRED ✓  reason=${endEvents[0].reason}`);
  } else {
    log("\x1b[1;31m[result]\x1b[0m", `SessionEnd NOT FIRED ✗`);
  }

  log("\x1b[90m[log-dump]\x1b[0m", `full hook log:`);
  for (const entry of logAfter) {
    log("\x1b[90m  \x1b[0m", JSON.stringify(entry));
  }

  return {
    method,
    exit: result,
    sessionStartFired: startEvents.length > 0,
    sessionEndFired: endEvents.length > 0,
    sessionEndReason: endEvents[0]?.reason || null,
  };
}

async function main() {
  const results = [];
  for (const method of METHODS) {
    results.push(await testMethod(method));
  }

  log("\x1b[1m[summary]\x1b[0m", "\n\n========== SUMMARY ==========");
  console.log("\nMethod        | Exit         | SessionStart | SessionEnd | Reason");
  console.log("------------- | ------------ | ------------ | ---------- | ------");
  for (const r of results) {
    const exit = r.exit.alreadyDead ? "already dead" : `code=${r.exit.code} sig=${r.exit.signal}`;
    console.log(
      `${r.method.padEnd(13)} | ${exit.padEnd(12)} | ${(r.sessionStartFired ? "YES ✓" : "NO ✗").padEnd(12)} | ${(r.sessionEndFired ? "YES ✓" : "NO ✗").padEnd(10)} | ${r.sessionEndReason || "-"}`
    );
  }
  process.exit(0);
}

main().catch((err) => { console.error("Test failed:", err); process.exit(1); });
