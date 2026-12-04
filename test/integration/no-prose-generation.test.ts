import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { extractUpstreamBody, generate } from "../../src/generate.ts";
import { writePluginFixture } from "../support/fixture.ts";

test("the no-prose wrapper, new in pstack 0.15.51, preserves manual invocation, publishes experimental with the delegation capability, with no new-skill diagnostic", () => {
  const scratch = join(import.meta.dirname, "..", "..", ".work", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "no-prose-wrapper-"));
  try {
    const body = "Audit unstructured agent-facing text in scope.\n\nFollow the Eval playbook of the **poteto-mode** skill for blinding.\n";
    const pluginDir = writePluginFixture(root, { skills: [{
      name: "no-prose",
      frontmatter: "name: no-prose\ndescription: Fixture.\ndisable-model-invocation: true",
      body,
    }] });
    const commit = "0".repeat(40);
    const result = generate({
      source: {
        selection: { kind: "git", repo: "https://example.test/plugins", ref: commit },
        trust: "untested-repo", commit, checkoutDir: root, pluginDir,
      },
      namespace: "pistack", cacheRoot: join(root, "cache"), adapterVersion: "test",
    });
    const wrapper = readFileSync(join(result.skillsDir, "pistack-no-prose", "SKILL.md"), "utf8");
    assert.match(wrapper, /^name: pistack-no-prose$/m);
    assert.match(wrapper, /^disable-model-invocation: true$/m);
    assert.match(wrapper, /^  pistack-support-tier: experimental$/m);
    assert.match(wrapper, /Requires host capabilities `delegation`/);
    assert.doesNotMatch(wrapper, /Requires these executables on PATH/);
    assert.equal(extractUpstreamBody(wrapper), body);
    assert.deepEqual(result.diagnostics.filter((diagnostic) => diagnostic.resource === "skill:no-prose"), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
