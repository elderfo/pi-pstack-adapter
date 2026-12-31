#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOUR = 3_600_000;
const SKILL = "pistack-poteto-mode";
const ADAPTER = "pi-pstack-adapter";
const RPIV = "npm:@juicesharp/rpiv-ask-user-question";
const deadline = Date.now() + (Number(process.env.SLACKLINE_CHECK_TIMEOUT || 300) - 15) * 1000;

const PROBE = `export default function (pi) {
  pi.registerCommand("e1-tools", {
    handler: async () => {
      const tools = pi.getAllTools().map((tool) => ({ name: tool.name, source: tool.sourceInfo?.source }));
      pi.sendMessage({ customType: "e1-tools", content: JSON.stringify(tools), display: true });
    },
  });
}
`;

class NotYet extends Error {}

async function adapterSource() {
  const override = process.env.PISTACK_CHECK_ADAPTER_SPEC;
  if (override) {
    console.log(`override in use, not the released version: PISTACK_CHECK_ADAPTER_SPEC=${override}`);
    return override;
  }
  const tags = (process.env.SLACKLINE_LATEST_RELEASE ?? "").split(/\s+/).filter(Boolean);
  if (tags.length === 0) throw new NotYet("no release holds the merge yet");
  const version = tags.map((tag) => /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1]).find(Boolean);
  if (!version) throw new Error(`SLACKLINE_LATEST_RELEASE names no vX.Y.Z tag: ${tags.join(" ")}`);
  const answer = await fetch(`https://registry.npmjs.org/${ADAPTER}/${version}`, { signal: AbortSignal.timeout(30_000) });
  if (answer.status === 404) throw new NotYet(`${ADAPTER} ${version} isn't on npm yet`);
  if (!answer.ok) throw new Error(`the npm registry answered ${answer.status} for ${ADAPTER} ${version}`);
  return `npm:${ADAPTER}@${version}`;
}

function run(command, args, options) {
  const result = spawnSync(command, args, {
    ...options,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: Math.max(1, deadline - Date.now()),
    killSignal: "SIGKILL",
  });
  if (result.status !== 0) {
    const why = result.error?.message ?? `exited ${result.status ?? result.signal}`;
    throw new Error(`${[command, ...args].join(" ")}: ${why}\n${`${result.stdout}\n${result.stderr}`.trim().slice(-2000)}`);
  }
  return result.stdout;
}

function inspectSession(source) {
  const root = mkdtempSync(join(tmpdir(), "e1-"));
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const probe = join(root, "probe.js");
  writeFileSync(probe, PROBE);

  run("npm", ["install", "--prefix", join(root, "host"), "--no-audit", "--no-fund", "@earendil-works/pi-coding-agent"], { cwd });
  const pi = join(root, "host", "node_modules", ".bin", "pi");
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PISTACK_CACHE_DIR: join(root, "cache"),
    PISTACK_ALLOW_BOOTSTRAP: "1",
  };
  console.log(`pi ${run(pi, ["--version"], { cwd, env }).trim()}`);
  for (const one of [source, "npm:pi-subagents", RPIV]) {
    run(pi, ["install", one], { cwd, env });
    console.log(`installed ${one}`);
  }

  const input = [`/pistack-check ${SKILL}`, "/e1-tools"].map((message) => `${JSON.stringify({ type: "prompt", message })}\n`).join("");
  const output = run(pi, ["--mode", "rpc", "--no-session", "-e", probe], { cwd, env, input });
  const events = output.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const content = (customType) => {
    const event = events.find(({ type, message }) => type === "message_end" && message.customType === customType);
    if (!event) throw new Error(`the Pi session sent no ${customType} message:\n${output.slice(-2000)}`);
    return event.message.content;
  };
  return { report: content("pistack-check"), tools: JSON.parse(content("e1-tools")) };
}

function problemsIn({ report, tools }) {
  const question = tools.find(({ name }) => name === "ask_user_question");
  return [
    ...(question?.source === RPIV ? [] : [`ask_user_question comes from ${question?.source ?? "nowhere"}, not ${RPIV}`]),
    ...(tools.some(({ name }) => name === "ask_user") ? ["ask_user is among the tools, so rpiv isn't the only question provider"] : []),
    ...(report.includes("Prerequisites satisfied. Start the workflow.") ? [] : [`/pistack-check ${SKILL} isn't satisfied:\n${report}`]),
  ];
}

try {
  const session = inspectSession(await adapterSource());
  console.log(`question tools: ${session.tools.filter(({ name }) => name.startsWith("ask_user")).map(({ name, source }) => `${name} (${source})`).join(", ")}`);
  const problems = problemsIn(session);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  console.log(`PASS: /pistack-check ${SKILL} says "Prerequisites satisfied. Start the workflow."`);
} catch (error) {
  if (error instanceof NotYet) {
    console.log(error.message);
    console.log(new Date(Date.now() + HOUR).toISOString());
    process.exitCode = 75;
  } else {
    console.log(`FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
