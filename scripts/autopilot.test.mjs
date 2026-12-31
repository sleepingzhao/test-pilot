import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { fileURLToPath } from "node:url";

const executable = fileURLToPath(new URL("./autopilot.mjs", import.meta.url));
const id = "auto_" + "0".repeat(32);

async function fixture(t) {
  const calls = [];
  let outcome = "passed";
  const server = createServer(async (req, res) => {
    assert.equal(req.headers["x-testpilot-token"], "fixture-only");
    let raw = "";
    for await (const part of req) raw += part;
    calls.push([req.method, req.url, raw && JSON.parse(raw)]);
    res.setHeader("content-type", "application/json");
    if (req.url.endsWith("/preview")) res.end(JSON.stringify({ approved: 2 }));
    else if (outcome === "redirect") { res.writeHead(302, { location: "/other" }); res.end(); }
    else if (req.url.endsWith("/jobs")) res.end(JSON.stringify({ jobId: id }));
    else res.end(JSON.stringify({ id, status: outcome === "error" ? "failed" : "completed", outcome }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  async function cli(...args) {
    const child = spawn(process.execPath, [executable, "--", ...args, "--json"], {
      env: {
        ...process.env, TESTPILOT_API_URL: "http://127.0.0.1:" + server.address().port,
        TESTPILOT_API_TOKEN: "fixture-only",
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { err += chunk; });
    const [code] = await once(child, "close");
    assert.equal(err, "");
    assert.doesNotMatch(out, /fixture-only/);
    return { code, data: JSON.parse(out) };
  }
  return { calls, cli, set: next => { outcome = next; } };
}

test("preview and invalid CLI parameters never start a job", async t => {
  const f = await fixture(t);
  for (const args of [[], ["--target", "custom"], ["--target", "demo", "--url", "a"],
    ["--target", "real", "--mode", "bad"], ["--job", "../"], ["--unknown"]]) {
    assert.equal((await f.cli(...args)).code, 2);
  }
  assert.deepEqual(f.calls, []);
  const preview = await f.cli("--target", "demo", "--preview");
  assert.equal(preview.code, 0);
  assert.equal(preview.data.approved, 2);
  assert.deepEqual(f.calls.map(c => c[1]), ["/api/autopilot/preview"]);
});

test("CLI submits once, resumes by id, distinguishes failed, incomplete and empty runs", async t => {
  const f = await fixture(t);
  const start = await f.cli("--target", "custom", "--url", "http://localhost:4567", "--mode", "refresh", "--no-llm");
  assert.equal(start.code, 0);
  assert.equal(start.data.outcome, "passed");
  assert.deepEqual(f.calls[0], ["POST", "/api/autopilot/jobs",
    { target: "custom", mode: "refresh", customUrl: "http://localhost:4567", llm: false }]);
  assert.equal(f.calls[1][1], "/api/autopilot/jobs/" + id);
  for (const [outcome, expected] of [["failed", 1], ["review", 3], ["empty", 3], ["error", 2]]) {
    f.set(outcome);
    assert.equal((await f.cli("--job", id)).code, expected);
  }
  assert.equal(f.calls.filter(call => call[0] === "POST").length, 1);
});

test("a redirect does not forward the token or re-submit a batch", async t => {
  const f = await fixture(t);
  f.set("redirect");
  assert.equal((await f.cli("--target", "demo", "--mode", "replay")).code, 2);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][2].llm, false);
});
