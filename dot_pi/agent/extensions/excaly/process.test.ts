import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createProcessRunner } from "./process.ts";

const node = process.execPath;

describe("createProcessRunner", () => {
  it("passes argument arrays literally without a shell", async () => {
    const run = createProcessRunner();
    const outcome = await run(
      node,
      ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "a b", "$HOME", "--flag"],
      { cwd: "/tmp" },
    );
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.code, 0);
    assert.deepEqual(JSON.parse(outcome.stdout), ["a b", "$HOME", "--flag"]);
  });

  it("writes stdin and captures stdout and stderr", async () => {
    const run = createProcessRunner();
    const scene = '{"type":"excalidraw","elements":[]}\n';
    const outcome = await run(
      node,
      ["-e", "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{process.stdout.write(s);process.stderr.write('warn');});"],
      { cwd: "/tmp", stdin: scene },
    );
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.stdout, scene);
    assert.equal(outcome.stderr, "warn");
  });

  it("returns nonzero exit codes instead of throwing", async () => {
    const run = createProcessRunner();
    const outcome = await run(node, ["-e", "process.stderr.write('bad\\n');process.exit(3);"], { cwd: "/tmp" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.code, 3);
    assert.equal(outcome.stderr, "bad\n");
  });

  it("reports a missing executable as unavailable", async () => {
    const run = createProcessRunner();
    const outcome = await run("/tmp/excaly-does-not-exist-7f3a", ["version"], { cwd: "/tmp" });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.error.kind, "unavailable");
    assert.match(outcome.error.message, /not found/);
  });

  it("cancels through an AbortSignal", async () => {
    const run = createProcessRunner();
    const controller = new AbortController();
    const started = Date.now();
    const pending = run(node, ["-e", "setInterval(()=>{}, 1000)"], { cwd: "/tmp", signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.error.kind, "cancelled");
    assert.equal(outcome.cancelled, true);
    assert.equal(outcome.killed, true);
    assert.ok(Date.now() - started < 3000);
  });

  it("returns cancelled for an already aborted signal without spawning", async () => {
    const run = createProcessRunner();
    const controller = new AbortController();
    controller.abort();
    const outcome = await run(node, ["-e", "process.exit(0)"], { cwd: "/tmp", signal: controller.signal });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.error.kind, "cancelled");
  });

  it("times out a slow process", async () => {
    const run = createProcessRunner();
    const started = Date.now();
    const outcome = await run(node, ["-e", "setTimeout(()=>{}, 5000)"], { cwd: "/tmp", timeoutMs: 50 });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.error.kind, "timeout");
    assert.equal(outcome.timedOut, true);
    assert.equal(outcome.killed, true);
    assert.ok(Date.now() - started < 3000);
  });

  it("stops and truncates output past the byte cap", async () => {
    const run = createProcessRunner();
    const outcome = await run(node, ["-e", "process.stdout.write('x'.repeat(10000));setTimeout(()=>{}, 1000)"], {
      cwd: "/tmp",
      maxOutputBytes: 100,
    });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.error.kind, "output-limit");
    assert.equal(outcome.truncated, true);
    assert.ok(Buffer.byteLength(outcome.stdout) <= 100);
  });
});
