import assert from "node:assert/strict";
import { test } from "node:test";
import { activateDelegation, type ToolLoadout } from "../src/activation.ts";
import { detectCapabilities } from "../src/capabilities.ts";
import { type ConfigLayer, mergeConfig } from "../src/config.ts";
import {
  ORCA_DELEGATE_TOOL,
  ORCA_ENV_KEYS,
  SUBAGENT_TOOL,
  type DelegationHost,
  type ToolPresence,
  delegationHost,
  delegationOrder,
  inOrcaEnvironment,
  resolveDelegation,
} from "../src/delegation.ts";
import { gateDelegation } from "../src/gate.ts";
import { hostMappingDocument } from "../src/generate.ts";
import { formatOrcaStartReceipt, orcaCliCommand, orcaWorkerStartArgs, orcaWorktreeSelector, runOrcaDelegate, windowsBatchCommandLine } from "../src/orca.ts";
import { type RouteContext, type RouteDecision, routeDelegation } from "../src/route.ts";

const ORCA = ORCA_DELEGATE_TOOL;
const KNOWN = ["cliproxyapi/claude-opus-5-5", "cliproxyapi/gpt-6.1-sol", "cliproxyapi/kimi-k3"];
const resolveModel = (model: string) => KNOWN.find((id) => id === model || id.endsWith(`/${model}`));
const layer = (values: Record<string, unknown>): ConfigLayer => ({ label: "global", values: values as never });
const config = mergeConfig([
  layer({
    models: {
      feature: ["cliproxyapi/claude-opus-5-5:high", "cliproxyapi/gpt-6.1-sol:xhigh", "cliproxyapi/kimi-k3"],
      judgment: "cliproxyapi/kimi-k3",
    },
  }),
]);
const context = (overrides: Partial<RouteContext> = {}): RouteContext => ({
  config,
  parentModel: "cliproxyapi/claude-opus-5-5",
  parentThinking: "xhigh",
  resolveModel,
  ...overrides,
});

const ORCA_TOOL: ToolPresence = {
  name: ORCA,
  parameters: { properties: { task: {}, model: {}, effort: {}, worktree: {}, name: {}, taskTitle: {} } },
};
const SUBAGENT: ToolPresence = {
  name: SUBAGENT_TOOL,
  parameters: { properties: { agent: {}, task: {}, async: {}, model: {} } },
  sourceInfo: { source: "pi-subagents" },
};
const IN_ORCA: DelegationHost = { orca: true, platform: "linux" };
const OUTSIDE_ORCA: DelegationHost = { platform: "linux" };
const NO_CLAUDE = { exclude: ["claude-*"] };

async function rewritten(pending: Promise<RouteDecision>): Promise<Record<string, unknown>> {
  const decision = await pending;
  assert.equal(decision.kind, "rewrite", decision.kind === "block" ? decision.reason : "expected a rewrite");
  return (decision as { input: Record<string, unknown> }).input;
}

async function blocked(pending: Promise<RouteDecision>): Promise<string> {
  const decision = await pending;
  assert.equal(decision.kind, "block");
  const reason = (decision as { reason: string }).reason;
  assert.match(reason, /^Blocked by the pstack adapter: /);
  assert.match(reason, /This call was not retried\.$/);
  return reason;
}

function loadout(registered: readonly ToolPresence[], active: string[] = []): ToolLoadout & { active: string[] } {
  const state = { active: [...active] };
  return {
    get active() {
      return state.active;
    },
    getAllTools: () => registered,
    getActiveTools: () => [...state.active],
    setActiveTools: (names) => {
      state.active = names;
    },
  };
}

test("Orca environment markers are detected without mistaking the CLI override or adapter status marker", () => {
  assert.equal(inOrcaEnvironment({}), false);
  assert.equal(inOrcaEnvironment({ ORCA_PI_STATUS_OWNED: "1234" }), false);
  assert.equal(inOrcaEnvironment({ ORCA_CLI_COMMAND: "/opt/orca/bin/orca" }), false);
  assert.equal(inOrcaEnvironment({ ORCA_STRUCTURED_SESSION: "1" }), false);
  for (const key of ORCA_ENV_KEYS) {
    assert.equal(inOrcaEnvironment({ [key]: "set" }), true, key);
  }
  assert.equal(delegationHost({ ORCA_PANE_KEY: "pane:token", platform: "linux" }).orca, true);
  assert.equal(delegationHost({ ORCA_PI_STATUS_OWNED: "1234" }).orca, false);
});

test("inside an Orca environment the adapter routes delegation through orca_delegate ahead of pi-subagents", () => {
  const statuses = detectCapabilities([ORCA_TOOL, SUBAGENT], "t3", IN_ORCA);
  const delegation = statuses.find((status) => status.id === "delegation");
  assert.ok(delegation?.available);
  assert.equal(delegation.backend, "orca");
  assert.equal(delegation.provider, "Orca");
  assert.deepEqual(delegation.tools, [ORCA]);

  assert.deepEqual(
    delegationOrder("t3").map((backend) => backend.id),
    ["t3", "orca", "pi-subagents", "subagentura"],
  );
  const resolved = resolveDelegation([ORCA_TOOL, SUBAGENT], "t3", IN_ORCA);
  assert.equal(resolved.kind, "resolved");
  assert.equal(resolved.kind === "resolved" ? resolved.backend.id : undefined, "orca");
});

test("outside Orca, or without the Orca tool, delegation falls back to pi-subagents", () => {
  const outside = detectCapabilities([ORCA_TOOL, SUBAGENT], "t3", OUTSIDE_ORCA).find((status) => status.id === "delegation");
  assert.ok(outside?.available);
  assert.equal(outside.backend, "pi-subagents");
  assert.deepEqual(outside.tools, [SUBAGENT_TOOL]);

  const withoutTool = detectCapabilities([SUBAGENT], "t3", IN_ORCA).find((status) => status.id === "delegation");
  assert.ok(withoutTool?.available);
  assert.equal(withoutTool.backend, "pi-subagents");

  const unavailable = resolveDelegation([ORCA_TOOL], "t3", OUTSIDE_ORCA);
  assert.equal(unavailable.kind, "unavailable");
  assert.match(unavailable.kind === "unavailable" ? unavailable.problems.join(" ") : "", /only runs inside an Orca-managed session/);
});

test("an Orca session activates orca_delegate, while a session outside Orca activates subagent", () => {
  const inside = loadout([ORCA_TOOL, SUBAGENT]);
  assert.deepEqual(activateDelegation(inside, "t3", IN_ORCA), { kind: "activated", backend: "orca" });
  assert.deepEqual(inside.active, [ORCA]);

  const outside = loadout([ORCA_TOOL, SUBAGENT]);
  assert.deepEqual(activateDelegation(outside, "t3", OUTSIDE_ORCA), { kind: "activated", backend: "pi-subagents" });
  assert.deepEqual(outside.active, [SUBAGENT_TOOL]);
});

test("orca_delegate rewrites a pstack role into Orca model and effort arguments", async () => {
  const feature = await rewritten(routeDelegation(ORCA, { task: "do it", model: "pstack:feature" }, context()));
  assert.deepEqual(feature, { task: "do it", model: "cliproxyapi/claude-opus-5-5", effort: "high" });

  const filtered = await rewritten(routeDelegation(ORCA, { task: "do it", model: "pstack:feature" }, context({ filter: NO_CLAUDE })));
  assert.deepEqual(filtered, { task: "do it", model: "cliproxyapi/gpt-6.1-sol", effort: "xhigh" });

  const lowered = await rewritten(routeDelegation(ORCA, { task: "do it", model: "pstack:feature", effort: "low" }, context()));
  assert.equal(lowered.effort, "low");
  const ceiling = await rewritten(routeDelegation(ORCA, { task: "do it", model: "pstack:feature", effort: "max" }, context()));
  assert.equal(ceiling.effort, "high");

  const defaultThinking = await rewritten(routeDelegation(ORCA, { task: "do it", model: "pstack:judgment", effort: "low" }, context()));
  assert.deepEqual(defaultThinking, { task: "do it", model: "cliproxyapi/kimi-k3" }, "a role without a level keeps the worker default");
});

test("orca_delegate handles inheritance and concrete model forms the way Orca expects", async () => {
  const empty = mergeConfig([]);
  const inherit = await rewritten(routeDelegation(ORCA, { task: "x", model: "pstack:inherit" }, context({ config: empty })));
  assert.deepEqual(inherit, { task: "x", model: "cliproxyapi/claude-opus-5-5", effort: "xhigh" });
  const inheritedLower = await rewritten(routeDelegation(ORCA, { task: "x", model: "pstack:inherit", effort: "low" }, context({ config: empty })));
  assert.equal(inheritedLower.effort, "low");
  const unknownParent = await rewritten(routeDelegation(ORCA, { task: "x", model: "pstack:inherit" }, context({ config: empty, parentModel: undefined })));
  assert.deepEqual(unknownParent, { task: "x" });

  const suffixed = await rewritten(routeDelegation(ORCA, { task: "x", model: "cliproxyapi/kimi-k3:low" }, context()));
  assert.deepEqual(suffixed, { task: "x", model: "cliproxyapi/kimi-k3", effort: "low" });
  const concrete = { task: "x", model: "cliproxyapi/kimi-k3", effort: "medium" };
  const concreteDecision = await routeDelegation(ORCA, concrete, context());
  assert.equal(concreteDecision.kind, "unchanged");
  assert.deepEqual(concrete, { task: "x", model: "cliproxyapi/kimi-k3", effort: "medium" });
  const untouched = await routeDelegation(ORCA, { task: "x", model: "cliproxyapi/kimi-k3" }, context());
  assert.equal(untouched.kind, "unchanged");
});

test("orca_delegate rejects invalid efforts, missing models, and model ids Orca cannot address", async () => {
  assert.match(await blocked(routeDelegation(ORCA, { task: "x", model: "pstack:feature", effort: "turbo" }, context())), /`effort` is not one of/);
  assert.match(await blocked(routeDelegation(ORCA, { task: "x", effort: "low" }, context())), /takes `--effort` only with `--model`/);
  assert.match(await blocked(routeDelegation(ORCA, { task: "x", model: "kimi-k3" }, context())), /needs an exact `provider\/id`/);
  const badRole = mergeConfig([layer({ models: { feature: "kimi-k3" } })]);
  assert.match(await blocked(routeDelegation(ORCA, { task: "x", model: "pstack:feature" }, context({ config: badRole }))), /needs a Pi model id in `provider\/id` form/);
});

test("the model filter checks orca_delegate's model, blocking missing or inexact ids", () => {
  const filter = { filter: NO_CLAUDE, parentModel: "cliproxyapi/gpt-6.1-sol", resolveModel };
  assert.equal(gateDelegation(ORCA, { task: "x", model: "cliproxyapi/gpt-6.1-sol" }, filter).kind, "allow");
  assert.equal(gateDelegation(ORCA, { task: "x", model: "cliproxyapi/claude-opus-5-5" }, filter).kind, "block");
  assert.equal(gateDelegation(ORCA, { task: "x" }, filter).kind, "block");
  assert.equal(gateDelegation(ORCA, { task: "x", model: 42 }, filter).kind, "block");
  assert.equal(gateDelegation(ORCA, { task: "x", model: { id: "provider/model" } }, filter).kind, "block");
  assert.equal(gateDelegation(ORCA, { task: "x", model: "kimi-k3" }, filter).kind, "block");
  const allowedParent = { filter: NO_CLAUDE, parentModel: "cliproxyapi/gpt-6.1-sol", resolveModel };
  assert.match(
    gateDelegation(ORCA, { task: "x" }, allowedParent).kind === "block"
      ? (gateDelegation(ORCA, { task: "x" }, allowedParent) as { reason: string }).reason
      : "",
    /starts on Pi's own configured model/,
  );
});

test("Orca CLI resolution and worker-start arguments match Orca's Pi worker interface", () => {
  assert.equal(orcaCliCommand({ ORCA_CLI_COMMAND: "/opt/orca/bin/orca" }), "/opt/orca/bin/orca");
  assert.equal(orcaCliCommand({ ORCA_DEV_REPO_ROOT: "/src/orca" }), "orca-dev");
  assert.equal(orcaCliCommand({}), "orca");

  assert.deepEqual(
    orcaWorkerStartArgs({ task: "brief", model: "cliproxyapi/kimi-k3", effort: "high", worktree: "new-child", name: "candidate", taskTitle: "--Candidate" }),
    [
      "orchestration",
      "worker-start",
      "--environment",
      "local",
      "--agent",
      "pi",
      "--worktree=new-child",
      "--spec-file=-",
      "--json",
      "--model=cliproxyapi/kimi-k3",
      "--effort=high",
      "--name=candidate",
      "--task-title=--Candidate",
    ],
  );
  assert.deepEqual(orcaWorkerStartArgs({ task: "brief", model: "cliproxyapi/kimi-k3" }).slice(6, 8), ["--worktree=new-child", "--spec-file=-"]);
  assert.deepEqual(
    orcaWorkerStartArgs({ task: "brief", worktree: "new-child", name: "n", repo: "id:r" }),
    [
      "orchestration",
      "worker-start",
      "--environment",
      "local",
      "--agent",
      "pi",
      "--worktree=new-child",
      "--spec-file=-",
      "--json",
      "--name=n",
      "--repo=id:r",
    ],
  );
  assert.throws(() => orcaWorkerStartArgs({ task: "brief", worktree: "current", name: "n" }), /accepts `name` and `repo` only with worktree `new-child`/);
  assert.equal(orcaWorktreeSelector("root", { rootSelector: "path:/main" }), "path:/main");
  assert.equal(orcaWorktreeSelector("root", { folderWorkspace: true }), "current");
  assert.equal(orcaWorktreeSelector("current"), "current");
  assert.equal(orcaWorktreeSelector("path:/tmp/wt"), "path:/tmp/wt");
  assert.equal(orcaWorktreeSelector(undefined), "new-child");
  assert.equal(orcaWorktreeSelector(undefined, { folderWorkspace: true }), "current");
});

test("the Orca host mapping documents the new-child default, folder fallback, and root override", () => {
  const mapping = hostMappingDocument("pistack", "t3");
  assert.match(mapping, /in a Git worktree the worker starts in a new child worktree/);
  assert.match(mapping, /In an Orca folder workspace it stays in the caller's workspace/);
  assert.ok(mapping.includes('worktree: "root"` resolves to the project\'s main Git checkout'));
  assert.match(mapping, /name` and `repo` apply only to new worktrees/);
});

test("Windows batch launcher quotes safe values and refuses cmd metacharacters", async () => {
  assert.equal(
    windowsBatchCommandLine("C:\\Program Files\\Orca\\orca.cmd", ["orchestration", "--worktree", "my worktree"]),
    '"C:\\Program Files\\Orca\\orca.cmd" orchestration --worktree "my worktree"',
  );
  assert.throws(() => windowsBatchCommandLine("orca.cmd", ["--name", "bad%PATH%"]), /cmd\.exe would expand/);
  await assert.rejects(
    runOrcaDelegate(
      { task: "x", model: "cliproxyapi/kimi-k3", worktree: "new-child", name: "bad%PATH%" },
      { cwd: "/tmp", env: { ORCA_PANE_KEY: "pane:token", ORCA_CLI_COMMAND: "orca.cmd" }, platform: "win32" },
    ),
    /cmd\.exe would expand/,
  );
});

test("the Orca receipt keeps the dispatch identity and reports warnings for the next turn", () => {
  const text = formatOrcaStartReceipt(
    JSON.stringify({
      ok: true,
      result: {
        dispatchId: "d-1",
        taskId: "t-1",
        runId: "r-1",
        state: "ready",
        agent: "pi",
        model: "cliproxyapi/kimi-k3",
        effort: "high",
        terminal: "term-1",
        workspace: "ws-1",
        next: "End your turn.",
      },
    }),
  );
  assert.match(text, /^Orca worker started\.\n/);
  assert.match(text, /dispatch: d-1/);
  assert.match(text, /task: t-1/);
  assert.match(text, /run: r-1/);
  assert.match(text, /model: cliproxyapi\/kimi-k3/);
  assert.match(text, /effort: high/);
  assert.match(text, /next: End your turn\./);
  assert.throws(() => formatOrcaStartReceipt(""), /no recognizable start receipt.*outcome is unknown/);
  assert.throws(() => formatOrcaStartReceipt(JSON.stringify({ ok: true, result: { state: "ready" } })), /no recognizable start receipt/);
  assert.throws(() => formatOrcaStartReceipt(JSON.stringify({ ok: false, result: {} })), /no recognizable start receipt/);
  assert.match(formatOrcaStartReceipt(JSON.stringify({ ok: true, result: { dispatchId: "d-2", state: "outcome_unknown" } })), /^Orca worker start recorded\./);
});
