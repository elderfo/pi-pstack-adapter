import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { detectCapabilities } from "../../src/capabilities.ts";
import { mergeConfig } from "../../src/config.ts";
import { generate } from "../../src/generate.ts";
import { renderStatus } from "../../src/status.ts";
import type { ResolvedSource } from "../../src/types.ts";
import { makeTempDir, writePluginFixture } from "../support/fixture.ts";

const fromSubagentura = { source: "npm:pi-subagentura", path: "/home/me/.pi/agent/npm/node_modules/pi-subagentura/src/subagent.ts" };
const SUBAGENTURA = [
  {
    name: "subagent_isolated",
    parameters: { properties: { task: {}, model: {}, thinkingLevel: {}, async: {} } },
    sourceInfo: fromSubagentura,
  },
];
const OUTSIDE_T3 = { platform: "linux" } as const;

test("the status report names pi-subagentura as the active backend and its place in the order", () => {
  const root = makeTempDir("subagentura-status");
  const pluginDir = writePluginFixture(root, { skills: [{ name: "arena", body: "b\n" }] });
  const source: ResolvedSource = { selection: { kind: "local", path: root }, trust: "local", checkoutDir: root, pluginDir };
  const generation = generate({ source, namespace: "pistack", cacheRoot: join(root, "cache"), adapterVersion: "0.1.0", delegation: "subagentura" });
  const report = (delegation: "t3" | "subagentura") =>
    renderStatus({
      adapterVersion: "0.1.0",
      config: mergeConfig([{ label: "global", values: { delegation } }]),
      source,
      upstreamVersion: "0.15.51",
      generation,
      capabilities: detectCapabilities(SUBAGENTURA, delegation, OUTSIDE_T3),
      platform: "supported",
      platformName: "linux",
      modeActive: false,
      cacheRoot: join(root, "cache"),
      bootstrapped: false,
    });
  assert.match(report("subagentura"), /\| delegation order \| subagentura, then t3, then orca, then pi-subagents \|/);
  assert.match(report("subagentura"), /\| delegation \| subagentura \(pi-subagentura, `subagent_isolated`\) \|/);
  assert.match(report("t3"), /\| delegation order \| t3, then orca, then pi-subagents, then subagentura \|/);
  assert.match(report("t3"), /\| delegation \| subagentura \(pi-subagentura, `subagent_isolated`\) \|/);
});
