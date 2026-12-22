import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { ORCA_ENV_KEYS } from "../../src/delegation.ts";
import { runOrcaDelegate } from "../../src/orca.ts";
import { makeTempDir, writePluginFixture } from "../support/fixture.ts";

const saved = { ...process.env };
after(() => {
  process.env = saved;
});

function clearOrcaEnv(): void {
  for (const key of ORCA_ENV_KEYS) delete process.env[key];
}

test("orca_delegate passes the brief on stdin and the resolved model and effort to Orca's CLI", async () => {
  const root = makeTempDir("orca-cli");
  const script = join(root, "fake-orca.mjs");
  const log = join(root, "invocation.json");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const task = readFileSync(0, "utf8");
writeFileSync(process.env.FAKE_ORCA_LOG, JSON.stringify({ args, task }));
if (process.env.FAKE_ORCA_FAIL) {
  process.stdout.write(JSON.stringify({ ok: false, result: { failedStage: "worker-launch", lastError: "Invalid model", next: "Run orca models." } }));
  process.stderr.write("worker start failed\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ ok: true, result: { dispatchId: "d-123", taskId: "t-123", runId: "r-123", state: "ready", agent: "pi", model: "cliproxyapi/kimi-k3", effort: "high", next: "End your turn." } }));
`,
    "utf8",
  );
  let launcher = script;
  if (process.platform === "win32") {
    launcher = join(root, "fake-orca.cmd");
    writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  } else {
    chmodSync(script, 0o755);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, ORCA_PANE_KEY: "pane:token", ORCA_CLI_COMMAND: launcher, FAKE_ORCA_LOG: log };
  delete env.FAKE_ORCA_FAIL;

  const receipt = await runOrcaDelegate(
    { task: "The brief\nsecond line", model: "cliproxyapi/kimi-k3", effort: "high", worktree: "current" },
    { cwd: root, env, platform: process.platform },
  );
  assert.match(receipt, /^Orca worker started\./);
  assert.match(receipt, /dispatch: d-123/);
  assert.match(receipt, /state: ready/);
  assert.match(receipt, /next: End your turn\./);

  assert.ok(existsSync(log));
  const invocation = JSON.parse(readFileSync(log, "utf8")) as { args: string[]; task: string };
  assert.equal(invocation.task, "The brief\nsecond line");
  assert.deepEqual(invocation.args, [
    "orchestration",
    "worker-start",
    "--environment",
    "local",
    "--agent",
    "pi",
    "--worktree",
    "current",
    "--spec-file",
    "-",
    "--json",
    "--model",
    "cliproxyapi/kimi-k3",
    "--effort",
    "high",
  ]);

  await assert.rejects(
    runOrcaDelegate(
      { task: "fail", model: "cliproxyapi/kimi-k3", effort: "high" },
      { cwd: root, env: { ...env, FAKE_ORCA_FAIL: "1" }, platform: process.platform },
    ),
    /Orca could not start the worker \(worker-launch, exit 1\): Invalid model\nRun orca models\./,
  );
});

interface Tool {
  name: string;
  parameters?: unknown;
  execute(...args: unknown[]): Promise<{ content: { text: string }[] }>;
}

async function host(includeSubagent: boolean) {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const tools = new Map<string, Tool>();
  const active: string[] = [];
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerCommand: () => {},
    sendMessage: () => {},
    appendEntry: () => {},
    getAllTools: () => [
      ...[...tools.values()].map((tool) => ({ name: tool.name, parameters: tool.parameters })),
      ...(includeSubagent
        ? [{ name: "subagent", parameters: { properties: { agent: {}, task: {}, async: {}, model: {} } }, sourceInfo: { source: "pi-subagents" } }]
        : []),
    ],
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active.length = 0;
      active.push(...names);
    },
    events: {
      emit: () => {},
      on: () => {},
    },
  };
  const ctx = {
    cwd: root,
    hasUI: false,
    ui: { notify: () => {} },
    isProjectTrusted: () => true,
    model: { provider: "cliproxyapi", id: "gpt-6.1-sol" },
    thinkingLevel: "xhigh",
    modelRegistry: {
      getAvailable: () => [
        { provider: "cliproxyapi", id: "gpt-6.1-sol", reasoning: true },
        { provider: "cliproxyapi", id: "claude-opus-5-5", reasoning: true },
      ],
    },
    scopedModels: [],
    sessionManager: { getBranch: () => [] },
  };
  const { default: extension } = await import("../../index.ts");
  extension(pi as never);
  const emit = async (event: string, payload: unknown = {}) => {
    let result: unknown;
    for (const handler of handlers.get(event) ?? []) result = (await handler(payload, ctx)) ?? result;
    return result;
  };
  const call = async (params: Record<string, unknown>) =>
    (await (tools.get("pstack_adapter") as Tool).execute("id", params, undefined, undefined, ctx)).content[0]?.text ?? "";
  return { tools, active, emit, call };
}

const root = makeTempDir("orca-host");
const checkout = join(root, "checkout");
writePluginFixture(checkout, { skills: [{ name: "arena", body: "\n# arena\n" }], agents: [] });
for (const key of Object.keys(process.env)) if (key.startsWith("PISTACK_")) delete process.env[key];
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.PISTACK_UPSTREAM_PATH = checkout;
process.env.PISTACK_CACHE_DIR = join(root, "cache");

test("inside Orca the extension registers orca_delegate, activates it, and routes role references before Orca sees them", async () => {
  clearOrcaEnv();
  process.env.ORCA_PANE_KEY = "pane:token";
  const session = await host(true);
  assert.ok(session.tools.has("orca_delegate"));
  await session.emit("session_start", { reason: "startup" });
  const status = await session.call({ action: "status" });
  assert.match(status, /\| delegation \| orca \(Orca, `orca_delegate`\) \|/);

  await session.emit("input", { text: "/skill:pistack-arena", source: "user", images: [] });
  assert.ok(session.active.includes("orca_delegate"));
  assert.equal(session.active.includes("subagent"), false);

  const input = { task: "run the child", model: "pstack:inherit" };
  assert.equal(await session.emit("tool_call", { toolName: "orca_delegate", input }), undefined);
  assert.equal(input.model, "cliproxyapi/gpt-6.1-sol");
  assert.equal((input as { effort?: string }).effort, "xhigh");

  await session.call({ action: "set_filter", exclude: ["claude-*"] });
  const allowed = { task: "run the child", model: "pstack:inherit" };
  assert.equal(await session.emit("tool_call", { toolName: "orca_delegate", input: allowed }), undefined);
  assert.equal(allowed.model, "cliproxyapi/gpt-6.1-sol");
  const blocked = { task: "run the child", model: "cliproxyapi/claude-opus-5-5" };
  const decision = (await session.emit("tool_call", { toolName: "orca_delegate", input: blocked })) as { block?: boolean; reason?: string };
  assert.equal(decision.block, true);
  assert.match(decision.reason ?? "", /excludes/);
});

test("outside Orca the extension registers no orca_delegate and falls back to pi-subagents", async () => {
  clearOrcaEnv();
  const session = await host(true);
  assert.equal(session.tools.has("orca_delegate"), false);
  await session.emit("session_start", { reason: "startup" });
  const status = await session.call({ action: "status" });
  assert.match(status, /\| delegation \| pi-subagents \(pi-subagents, `subagent`\) \|/);

  await session.emit("input", { text: "/skill:pistack-arena", source: "user", images: [] });
  assert.ok(session.active.includes("subagent"));
  assert.equal(session.active.includes("orca_delegate"), false);
});
