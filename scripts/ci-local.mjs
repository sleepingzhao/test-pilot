#!/usr/bin/env node
/**
 * Local release gate — run via `pnpm verify`. No remote CI; see docs/LOCAL-GATE.md.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function run(cmd, args, opts = {}) {
  // pnpm on Windows is usually a .cmd shim. Reuse the package manager that
  // launched this script, keeping filenames as separate argv entries.
  const cli = cmd === "pnpm" && process.env.npm_execpath;
  const useNode = cli && /\.[cm]?js$/i.test(cli);
  const r = spawnSync(useNode ? process.execPath : cmd, useNode ? [cli, ...args] : args, {
    cwd: root,
    stdio: "inherit",
    shell: false,
    ...opts,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) process.exit(r.status ?? 1);
}

function runIn(dir, cmd, args) {
  run(cmd, args, { cwd: join(root, dir) });
}

console.log("ci-local: typecheck (builds workspace first)");
run("pnpm", ["typecheck"]);

console.log("ci-local: validate IR files");
for (const sub of ["examples/demo-webapp/tests", "examples/pilot-admin/tests", "examples/negative-probes"]) {
  const dir = join(root, sub);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json") && n !== "probe-catalog.json")) {
    run(process.execPath, [join(root, "packages/cli/dist/cli.js"), "validate", join(sub, f)]);
  }
}

console.log("ci-local: unit tests");
run(process.execPath, ["--test", "scripts/autopilot.test.mjs"]);
runIn("packages/test-ir", "pnpm", ["test"]);
runIn("packages/planner", "pnpm", ["test"]);
runIn("packages/detect", "pnpm", ["test"]);
runIn("packages/assertions", "pnpm", ["test"]);
runIn("packages/evidence", "pnpm", ["test"]);
runIn("packages/fixtures", "pnpm", ["test"]);
runIn("packages/mechanisms", "pnpm", ["test"]);
runIn("packages/recorder-web", "pnpm", ["test"]);
runIn("packages/runner-web", "pnpm", ["test"]);
runIn("services/test-management", "pnpm", ["test"]);
runIn("examples/demo-webapp", "pnpm", ["test"]);

console.log("ci-local: smoke:demo");
run("pnpm", ["smoke:demo"]);

console.log("ci-local: negative-probes");
run("pnpm", ["negative-probes"]);

console.log("ci-local: OK");
