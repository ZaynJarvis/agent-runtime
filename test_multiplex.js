import { spawn } from "child_process";

const cwd = process.argv[2] || process.cwd();
const model = "sonnet";
const CLAUDE_ARGS = [
  "--dangerously-skip-permissions", "--verbose",
  "--output-format", "stream-json",
  "--input-format", "stream-json",
  "--model", model,
];
const baseEnv = { ...process.env, FORCE_COLOR: "0" };
delete baseEnv.CLAUDECODE;

const log = (tag, msg) => console.error(`\x1b[90m[${new Date().toISOString().slice(11, 23)}]\x1b[0m ${tag} ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeClaude() {
  const child = spawn("claude", CLAUDE_ARGS, { cwd, stdio: ["pipe", "pipe", "pipe"], env: baseEnv });
  child.stderr.on("data", () => {});
  return child;
}

function collectEvents(child, label) {
  const events = [];
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        events.push(ev);
        if (ev.type === "system" && ev.subtype === "init") {
          log(`\x1b[32m[${label}:init]\x1b[0m`, `sid=${ev.session_id}`);
        } else if (ev.type === "assistant") {
          const text = ev.message?.content?.filter(b => b.type === "text").map(b => b.text).join("") || "";
          if (text) log(`\x1b[34m[${label}:assistant]\x1b[0m`, text.slice(0, 150));
        } else if (ev.type === "result") {
          log(`\x1b[36m[${label}:result]\x1b[0m`, `stop=${ev.stop_reason} sid=${ev.session_id}`);
        }
      } catch {}
    }
  });
  return events;
}

function sendMsg(child, text, sessionId) {
  const msg = {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    ...(sessionId ? { session_id: sessionId } : {}),
  };
  child.stdin.write(JSON.stringify(msg) + "\n");
}

function waitForResult(events, count) {
  return new Promise((resolve) => {
    const check = setInterval(() => {
      const results = events.filter(e => e.type === "result");
      if (results.length >= count) { clearInterval(check); resolve(); }
    }, 200);
  });
}

function gracefulStop(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) { resolve(); return; }
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 5000);
    child.on("exit", () => { clearTimeout(timer); resolve(); });
    child.stdin.end();
  });
}

async function main() {
  // ─── Test 0: does session_init fire without sending a message? ───
  log("\x1b[1;35m[test0]\x1b[0m", "=== spawn claude without sending anything, wait 5s ===");
  const proc0 = makeClaude();
  const events0 = collectEvents(proc0, "idle");
  await sleep(5000);
  const inits0 = events0.filter(e => e.type === "system" && e.subtype === "init");
  log("\x1b[1;33m[test0]\x1b[0m", `system.init events without message: ${inits0.length} (${inits0.length === 0 ? "CONFIRMED: no init without message" : "SURPRISE: init fired!"})`);
  await gracefulStop(proc0);

  // ─── Test 1: create session A ───
  log("\x1b[1;35m[test1]\x1b[0m", "=== create session A ===");
  const procA = makeClaude();
  const eventsA = collectEvents(procA, "A");
  sendMsg(procA, "You are session A. My secret word is APPLE. Remember it. Reply: I am session A, secret=APPLE");
  await waitForResult(eventsA, 1);
  const sidA = eventsA.find(e => e.type === "system" && e.subtype === "init")?.session_id;
  log("\x1b[1;32m[test1]\x1b[0m", `session A: ${sidA}`);
  await gracefulStop(procA);

  // ─── Test 2: create session B ───
  log("\x1b[1;35m[test2]\x1b[0m", "=== create session B ===");
  const procB = makeClaude();
  const eventsB = collectEvents(procB, "B");
  sendMsg(procB, "You are session B. My secret word is BANANA. Remember it. Reply: I am session B, secret=BANANA");
  await waitForResult(eventsB, 1);
  const sidB = eventsB.find(e => e.type === "system" && e.subtype === "init")?.session_id;
  log("\x1b[1;32m[test2]\x1b[0m", `session B: ${sidB}`);
  await gracefulStop(procB);

  // ─── Test 3: multiplex — single proc, alternate session_ids ───
  log("\x1b[1;35m[test3]\x1b[0m", "=== multiplex: new proc, send to session A then session B ===");
  const procM = makeClaude();
  const eventsM = collectEvents(procM, "MUX");

  log("\x1b[1;33m[test3]\x1b[0m", `sending to session A (${sidA}): "What is my secret word?"`);
  sendMsg(procM, "What is my secret word? Reply with ONLY the word.", sidA);
  await waitForResult(eventsM, 1);

  const muxInitSid = eventsM.find(e => e.type === "system" && e.subtype === "init")?.session_id;
  const firstAnswer = eventsM
    .filter(e => e.type === "assistant")
    .flatMap(e => e.message?.content?.filter(b => b.type === "text").map(b => b.text) || [])
    .join("");
  log("\x1b[1;33m[test3]\x1b[0m", `mux proc initialized with sid=${muxInitSid}`);
  log("\x1b[1;33m[test3]\x1b[0m", `answer to A query: "${firstAnswer.trim()}"`);

  log("\x1b[1;33m[test3]\x1b[0m", `sending to session B (${sidB}): "What is my secret word?"`);
  sendMsg(procM, "What is my secret word? Reply with ONLY the word.", sidB);
  await waitForResult(eventsM, 2);

  const allAssistants = eventsM.filter(e => e.type === "assistant");
  const resultsM = eventsM.filter(e => e.type === "result");
  const secondAnswer = allAssistants
    .slice(allAssistants.findIndex((_, i, arr) => {
      const prior = arr.slice(0, i);
      return prior.some(a => a.message?.content?.some(b => b.text?.includes(firstAnswer.trim())));
    }) || allAssistants.length / 2)
    .flatMap(e => e.message?.content?.filter(b => b.type === "text").map(b => b.text) || [])
    .join("");

  log("\x1b[1;33m[test3]\x1b[0m", `second result sid: ${resultsM[1]?.session_id}`);

  await gracefulStop(procM);

  // ─── Summary ───
  log("\x1b[1m[summary]\x1b[0m", "\n\n========== SUMMARY ==========");
  console.log(`\nTest 0 - Init without message: ${inits0.length === 0 ? "NO init (confirmed)" : "YES init (unexpected)"}`);
  console.log(`Test 1 - Session A sid: ${sidA}`);
  console.log(`Test 2 - Session B sid: ${sidB}`);
  console.log(`Test 3 - Mux proc init sid: ${muxInitSid}`);
  console.log(`         Mux proc locked to: ${muxInitSid === sidA ? "session A ✓" : muxInitSid === sidB ? "session B" : "NEW session?!"}`);
  console.log(`         Query A answer: "${firstAnswer.trim()}"`);
  console.log(`         Query B result sid: ${resultsM[1]?.session_id}`);
  console.log(`         Did it switch? ${resultsM[1]?.session_id === sidB ? "YES — multiplex works!" : resultsM[1]?.session_id === sidA ? "NO — stuck on session A" : "UNCLEAR"}`);

  console.log(`\nAll result sids: ${resultsM.map(r => r.session_id).join(", ")}`);
  console.log(`All init events: ${eventsM.filter(e => e.type === "system" && e.subtype === "init").map(e => e.session_id).join(", ")}`);

  process.exit(0);
}

main().catch((err) => { console.error("Test failed:", err); process.exit(1); });
