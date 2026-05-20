import { spawn } from "child_process";

const cwd = process.argv[2] || process.cwd();
const model = "sonnet";
const baseEnv = { ...process.env, FORCE_COLOR: "0" };
delete baseEnv.CLAUDECODE;

const log = (tag, msg) => console.error(`\x1b[90m[${new Date().toISOString().slice(11, 23)}]\x1b[0m ${tag} ${msg}`);

function makeClaude(extraArgs = []) {
  const args = [
    "--dangerously-skip-permissions", "--verbose",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--model", model,
    ...extraArgs,
  ];
  return spawn("claude", args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: baseEnv });
}

function send(child, text) {
  const msg = { type: "user", message: { role: "user", content: [{ type: "text", text }] } };
  child.stdin.write(JSON.stringify(msg) + "\n");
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
        if (ev.type === "system" && ev.subtype === "init")
          log(`\x1b[32m[${label}:init]\x1b[0m`, "sid=" + ev.session_id);
        else if (ev.type === "assistant") {
          const text = (ev.message?.content || []).filter(b => b.type === "text").map(b => b.text).join("");
          if (text) log(`\x1b[34m[${label}:reply]\x1b[0m`, text.slice(0, 150));
        } else if (ev.type === "result")
          log(`\x1b[36m[${label}:result]\x1b[0m`, "stop=" + ev.stop_reason + " sid=" + ev.session_id);
      } catch {}
    }
  });
  child.stderr.on("data", () => {});
  return events;
}

function waitForResult(events, n) {
  return new Promise((resolve) => {
    const t = setInterval(() => {
      if (events.filter(e => e.type === "result").length >= n) { clearInterval(t); resolve(); }
    }, 200);
  });
}

function gracefulStop(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) { resolve(); return; }
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.on("exit", () => { clearTimeout(timer); resolve(); });
    child.stdin.end();
  });
}

async function main() {
  log("\x1b[1;35m[phase1]\x1b[0m", "=== create session, teach it a secret ===");
  const proc1 = makeClaude();
  const ev1 = collectEvents(proc1, "P1");
  send(proc1, "Remember this: my secret code is PINEAPPLE-42. Reply: secret stored.");
  await waitForResult(ev1, 1);
  const sid = ev1.find(e => e.type === "system" && e.subtype === "init")?.session_id;
  log("\x1b[1;32m[phase1]\x1b[0m", "session=" + sid);
  await gracefulStop(proc1);

  log("\x1b[1;35m[phase2]\x1b[0m", "=== resume with --resume, NO session_id in JSON, ask for secret ===");
  const proc2 = makeClaude(["--resume", sid]);
  const ev2 = collectEvents(proc2, "P2");
  send(proc2, "What is my secret code? Reply with ONLY the code, nothing else.");
  await waitForResult(ev2, 1);

  const resumedSid = ev2.find(e => e.type === "system" && e.subtype === "init")?.session_id;
  const answer = ev2
    .filter(e => e.type === "assistant")
    .flatMap(e => (e.message?.content || []).filter(b => b.type === "text").map(b => b.text))
    .join("").trim();

  await gracefulStop(proc2);

  log("\x1b[1m[summary]\x1b[0m", "\n========== RESULTS ==========");
  console.log("Original session:  " + sid);
  console.log("Resumed session:   " + resumedSid);
  console.log("Same session?      " + (sid === resumedSid ? "YES" : "NO (new: " + resumedSid + ")"));
  console.log("Answer:            " + answer);
  console.log("Has secret?        " + (answer.includes("PINEAPPLE") ? "YES - resume works without session_id in JSON!" : "NO - resume failed"));

  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
