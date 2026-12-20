import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, it } from "node:test";
import packageJson from "../package.json";

const PLACEHOLDER_TEST = 'import { it } from "node:test";\nit("placeholder", () => {});\n';

describe("npm test script", () => {
  it("runs top-level and nested test files together", () => {
    const project = mkdtempSync(join(tmpdir(), "workflowy-mcp-test-script-"));
    try {
      mkdirSync(join(project, "tests", "nested"), { recursive: true });
      writeFileSync(join(project, "tests", "top.test.ts"), PLACEHOLDER_TEST);
      writeFileSync(join(project, "tests", "nested", "inner.test.ts"), PLACEHOLDER_TEST);

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${resolve("node_modules", ".bin")}${delimiter}${process.env.PATH ?? ""}`,
      };
      // The outer test runner sets this for its own child processes.
      delete env.NODE_TEST_CONTEXT;

      const output = execSync(`${packageJson.scripts.test} --test-reporter=tap`, {
        cwd: project,
        env,
        encoding: "utf8",
      });

      assert.match(output, /^# tests 2$/m, output);
      assert.match(output, /^# fail 0$/m, output);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});
