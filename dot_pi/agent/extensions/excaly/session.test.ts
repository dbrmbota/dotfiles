import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { RunOptions } from "./cli.ts";
import type { ReviewDelivery } from "./delivery.ts";
import type { ReviewListener, WatchStartResult, WatchStatus } from "./listener.ts";
import type { ProcessOutcome } from "./process.ts";
import {
  createSessionCoordinator,
  WATCH_STATUS_NOTICE,
  type FileMutationQueue,
  type OpenSessionResult,
} from "./session.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync("/tmp/excaly-session-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function until(predicate: () => boolean, label = "condition"): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${label}`);
}

function okOutcome(code = 0, stdout = "", stderr = ""): ProcessOutcome {
  return { ok: true, code, stdout, stderr, killed: false, truncated: false, timedOut: false, cancelled: false };
}

function errorOutcome(
  kind: "unavailable" | "spawn" | "cancelled" | "timeout" | "output-limit",
  message: string,
): ProcessOutcome {
  return {
    ok: false,
    code: null,
    error: { kind, message },
    stdout: "",
    stderr: "",
    killed: false,
    truncated: false,
    timedOut: kind === "timeout",
    cancelled: kind === "cancelled",
  };
}

function makeScene(dir: string, name = "scene.excalidraw"): string {
  const file = join(dir, name);
  writeFileSync(file, '{"type":"excalidraw","elements":[]}\n');
  return realpathSync(file);
}

interface RunCall {
  args: string[];
  options: RunOptions;
}

type RunHandler = (args: readonly string[], options: RunOptions, call: RunCall) => Promise<ProcessOutcome> | ProcessOutcome;

function defaultRunHandler(args: readonly string[], _options: RunOptions): ProcessOutcome {
  if (args[0] === "open") {
    const target = args[args.length - 1];
    if (target && !existsSync(target)) writeFileSync(target, '{"type":"excalidraw","elements":[]}\n');
    return okOutcome(0, "http://127.0.0.1:4321/?token=secret-open-token\n", "");
  }
  return okOutcome(0, "", "");
}

function makeAdapter(order: string[], handler: RunHandler = defaultRunHandler) {
  const calls: RunCall[] = [];
  const run = async (args: readonly string[], options: RunOptions): Promise<ProcessOutcome> => {
    const call: RunCall = { args: [...args], options };
    calls.push(call);
    order.push(`run:${args[0]}`);
    return await handler(args, options, call);
  };
  return { adapter: { run }, calls, handler, setHandler(next: RunHandler) { handler = next; } };
}

function makeQueue(order: string[]) {
  const calls: string[] = [];
  const fileMutationQueue: FileMutationQueue = async (target, fn) => {
    calls.push(target);
    order.push(`queue:start:${target}`);
    try {
      return await fn();
    } finally {
      order.push(`queue:end:${target}`);
    }
  };
  return { fileMutationQueue, calls };
}

interface ListenerControl {
  order: string[];
  statusesMap: Map<string, WatchStatus>;
  watchCalls: Array<{ path: string; cwd: string }>;
  stopCanonicalCalls: Array<{ path: string; reason: string }>;
  stopAllCalls: string[];
  handler: (path: string, options: { cwd: string }) => Promise<WatchStartResult> | WatchStartResult;
  listener: ReviewListener;
}

function makeListener(
  order: string[],
  watchHandler?: (path: string, options: { cwd: string }) => Promise<WatchStartResult> | WatchStartResult,
): ListenerControl {
  const statusesMap = new Map<string, WatchStatus>();
  const watchCalls: Array<{ path: string; cwd: string }> = [];
  const stopCanonicalCalls: Array<{ path: string; reason: string }> = [];
  const stopAllCalls: string[] = [];
  const defaultHandler = (path: string): WatchStartResult => {
    const existing = statusesMap.get(path);
    if (existing !== undefined && existing.state === "watching") {
      return { ok: true, outcome: "reused", status: { ...existing } };
    }
    const status: WatchStatus = { path, state: "watching" };
    statusesMap.set(path, status);
    return { ok: true, outcome: "started", status: { ...status } };
  };
  const control: ListenerControl = {
    order,
    statusesMap,
    watchCalls,
    stopCanonicalCalls,
    stopAllCalls,
    handler: watchHandler ?? defaultHandler,
    listener: undefined as unknown as ReviewListener,
  };

  function watch(path: string, watchOptions: { cwd: string }): Promise<WatchStartResult> {
    watchCalls.push({ path, cwd: watchOptions.cwd });
    order.push(`listener.watch:${path}`);
    return Promise.resolve(control.handler(path, watchOptions)).then((result) => {
      if (result.ok) statusesMap.set(path, { ...result.status });
      return result;
    });
  }

  async function stopCanonical(path: string, reason: string): Promise<WatchStatus | undefined> {
    stopCanonicalCalls.push({ path, reason });
    order.push(`listener.stopCanonical:${path}:${reason}`);
    const existing = statusesMap.get(path);
    if (existing === undefined) return undefined;
    const stopped: WatchStatus = { path, state: "stopped", reason };
    statusesMap.set(path, stopped);
    return { ...stopped };
  }

  async function stopAll(reason: string): Promise<void> {
    stopAllCalls.push(reason);
    order.push(`listener.stopAll:${reason}`);
    for (const [path, status] of statusesMap) {
      if (status.state === "watching") {
        statusesMap.set(path, { path, state: "stopped", reason });
      }
    }
  }

  control.listener = {
    watch,
    stop(scenePath, stopOptions) {
      order.push(`listener.stop:${scenePath}:${stopOptions.reason}`);
      return stopCanonical(scenePath, stopOptions.reason);
    },
    stopCanonical,
    stopAll,
    status(scenePath) {
      const status = statusesMap.get(scenePath);
      return status === undefined ? undefined : { ...status };
    },
    statusCanonical(path) {
      const status = statusesMap.get(path);
      return status === undefined ? undefined : { ...status };
    },
    statuses() {
      return [...statusesMap.values()].map((status) => ({ ...status })).sort((a, b) => a.path.localeCompare(b.path));
    },
  };
  return control;
}

interface DeliveryControl {
  api: ReviewDelivery;
  pendingPaths(): string[];
  enqueuePath(path: string): boolean;
  calls: { dispose: number; invalidate: number; invalidatePath: Array<{ path: string; reason?: string }> };
}

function makeDelivery(order: string[]): DeliveryControl {
  const pending: string[] = [];
  const calls = { dispose: 0, invalidate: 0, invalidatePath: [] as Array<{ path: string; reason?: string }> };
  let disposed = false;
  const api: ReviewDelivery = {
    enqueue(verdict) {
      if (disposed) return false;
      pending.push(verdict.path);
      return true;
    },
    recheck() {
      return false;
    },
    beginPrompt() {},
    endPrompt() {
      return false;
    },
    invalidate(_reason) {
      calls.invalidate += 1;
      order.push("delivery.invalidate");
      const cleared = pending.length;
      pending.length = 0;
      return cleared;
    },
    invalidatePath(path, reason) {
      calls.invalidatePath.push({ path, ...(reason !== undefined ? { reason } : {}) });
      order.push(`delivery.invalidatePath:${path}`);
      let cleared = 0;
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        if (pending[i] === path) {
          pending.splice(i, 1);
          cleared += 1;
        }
      }
      return cleared;
    },
    dispose() {
      calls.dispose += 1;
      order.push("delivery.dispose");
      const cleared = pending.length;
      pending.length = 0;
      disposed = true;
      return cleared;
    },
    pendingCount() {
      return pending.length;
    },
    isDisposed() {
      return disposed;
    },
  };
  return {
    api,
    pendingPaths: () => [...pending],
    enqueuePath(path: string) {
      return api.enqueue({ path } as never);
    },
    calls,
  };
}

function setup(options: { run?: RunHandler; watch?: (path: string, opts: { cwd: string }) => Promise<WatchStartResult> | WatchStartResult } = {}) {
  const cwd = tempDir();
  const order: string[] = [];
  const adapter = makeAdapter(order, options.run ?? defaultRunHandler);
  const listener = makeListener(order, options.watch);
  const delivery = makeDelivery(order);
  const queue = makeQueue(order);
  const warnings: string[] = [];
  const coordinator = createSessionCoordinator({
    adapter: adapter.adapter,
    listener: listener.listener,
    delivery: delivery.api,
    fileMutationQueue: queue.fileMutationQueue,
    openTimeoutMs: 1234,
    closeTimeoutMs: 5678,
    warn: (message) => warnings.push(message),
  });
  return { cwd, order, adapter, listener, delivery, queue, warnings, coordinator };
}

function assertNoSecret(value: unknown): void {
  const text = JSON.stringify(value);
  assert.ok(!text.includes("secret-open-token"));
  assert.ok(!text.includes("secret-close-token"));
  assert.ok(!text.includes("secret-listener-token"));
}

describe("createSessionCoordinator open", () => {
  it("runs detached open under the mutation queue, enrolls cleanup, starts a listener and hides auth URLs", async () => {
    const h = setup();
    const signal = new AbortController().signal;
    const result = await h.coordinator.open("scene.excalidraw", { cwd: h.cwd, signal });
    const expected = realpathSync(join(h.cwd, "scene.excalidraw"));
    assert.equal(result.ok, true);
    assert.equal(result.path, expected);
    assert.equal(result.server.ok, true);
    assert.equal(result.server.outcome, "ready");
    assert.equal(result.listener.ok, true);
    assert.equal(result.listener.outcome, "started");
    assert.equal(result.listener.status?.state, "watching");
    assert.equal(result.cleanupTracked, true);
    assert.deepEqual(h.coordinator.cleanupPaths(), [expected]);
    assert.equal(h.queue.calls.length, 1);
    assert.equal(h.queue.calls[0], expected);
    assert.equal(h.adapter.calls.length, 1);
    assert.deepEqual(h.adapter.calls[0].args, ["open", "--detach", "--", expected]);
    assert.equal(h.adapter.calls[0].options.cwd, h.cwd);
    assert.equal(h.adapter.calls[0].options.timeoutMs, 1234);
    assert.equal(h.adapter.calls[0].options.signal, signal);
    assert.equal(h.listener.watchCalls.length, 1);
    assert.equal(h.listener.watchCalls[0].path, expected);
    assert.equal(h.listener.watchCalls[0].cwd, h.cwd);
    const queueStart = h.order.indexOf(`queue:start:${expected}`);
    const runOpen = h.order.indexOf("run:open");
    const queueEnd = h.order.indexOf(`queue:end:${expected}`);
    assert.ok(queueStart >= 0 && queueStart < runOpen && runOpen < queueEnd);
    assertNoSecret(result);
    assert.ok(!JSON.stringify(result).includes("http://"));
  });

  it("sanitizes successful open warnings and failed open diagnostics", async () => {
    const warning = setup({
      run: () => okOutcome(0, "http://127.0.0.1/?token=secret-open-token\n", "could not open browser http://127.0.0.1/?token=secret-open-token"),
    });
    const warned = await warning.coordinator.open("a.excalidraw", { cwd: warning.cwd });
    assert.equal(warned.ok, true);
    assert.match(warned.server.message ?? "", /\[redacted excaly URL\]/);
    assertNoSecret(warned);

    const failure = setup({
      run: () => okOutcome(1, "", "open failed at http://127.0.0.1/?token=secret-open-token"),
    });
    const failed = await failure.coordinator.open("a.excalidraw", { cwd: failure.cwd });
    assert.equal(failed.ok, false);
    assert.equal(failed.server.ok, false);
    assert.equal(failed.server.outcome, "failed");
    assert.match(failed.server.message ?? "", /\[redacted excaly URL\]/);
    assert.equal(failed.listener.outcome, "skipped");
    assert.equal(failed.cleanupTracked, false);
    assert.deepEqual(failure.coordinator.cleanupPaths(), []);
    assert.equal(failure.listener.watchCalls.length, 0);
    assertNoSecret(failed);
  });

  it("maps process errors to server failures without spawning a listener or enrolling cleanup", async () => {
    const h = setup({ run: () => errorOutcome("unavailable", "excaly not found; install the Excaly CLI") });
    const result = await h.coordinator.open("missing.excalidraw", { cwd: h.cwd });
    assert.equal(result.ok, false);
    assert.equal(result.server.outcome, "failed");
    assert.match(result.server.message ?? "", /not found/);
    assert.equal(result.listener.outcome, "skipped");
    assert.equal(result.cleanupTracked, false);
    assert.deepEqual(h.coordinator.cleanupPaths(), []);
    assert.equal(h.listener.watchCalls.length, 0);
  });

  it("rejects invalid paths before spawning or queueing", async () => {
    const h = setup();
    const blank = await h.coordinator.open("", { cwd: h.cwd });
    assert.equal(blank.ok, false);
    assert.equal(blank.server.outcome, "skipped");
    assert.equal(blank.cleanupTracked, false);
    const nul = await h.coordinator.open("bad\0path.excalidraw", { cwd: h.cwd });
    assert.equal(nul.ok, false);
    assert.equal(nul.listener.outcome, "skipped");
    assert.equal(h.adapter.calls.length, 0);
    assert.equal(h.queue.calls.length, 0);
    assert.equal(h.listener.watchCalls.length, 0);
  });

  it("keeps server cleanup enrolled when subscription fails and allows reopen to resubscribe", async () => {
    let mode: "reject" | "fail" | "ok" = "reject";
    const h = setup({
      watch: async (path) => {
        if (mode === "reject") throw new Error("watch failed http://127.0.0.1/?token=secret-listener-token");
        if (mode === "fail") {
          return { ok: false, error: { kind: "path", message: "cannot subscribe http://127.0.0.1/?token=secret-listener-token" } };
        }
        h.listener.statusesMap.set(path, { path, state: "watching" });
        return { ok: true, outcome: "started", status: { path, state: "watching" } };
      },
    });

    const first = await h.coordinator.open("scene.excalidraw", { cwd: h.cwd });
    const expected = realpathSync(join(h.cwd, "scene.excalidraw"));
    assert.equal(first.ok, false);
    assert.equal(first.server.ok, true);
    assert.equal(first.server.outcome, "ready");
    assert.equal(first.listener.ok, false);
    assert.equal(first.listener.outcome, "failed");
    assert.match(first.listener.error ?? "", /\[redacted excaly URL\]/);
    assert.equal(first.cleanupTracked, true);
    assert.deepEqual(h.coordinator.cleanupPaths(), [expected]);
    assertNoSecret(first);

    mode = "fail";
    const second = await h.coordinator.open("scene.excalidraw", { cwd: h.cwd });
    assert.equal(second.server.ok, true);
    assert.equal(second.listener.outcome, "failed");
    assert.equal(second.cleanupTracked, true);
    assert.deepEqual(h.coordinator.cleanupPaths(), [expected]);
    assert.equal(h.listener.watchCalls.length, 2);

    mode = "ok";
    const reopened = await h.coordinator.open("scene.excalidraw", { cwd: h.cwd });
    assert.equal(reopened.ok, true);
    assert.equal(reopened.server.ok, true);
    assert.equal(reopened.listener.ok, true);
    assert.equal(reopened.listener.outcome, "started");
    assert.equal(reopened.cleanupTracked, true);
    assert.deepEqual(h.coordinator.cleanupPaths(), [expected]);
    assert.equal(h.listener.watchCalls.length, 3);
  });

  it("reuses the listener and keeps one cleanup entry across canonical aliases", async () => {
    const h = setup();
    const realScene = makeScene(h.cwd);
    const aliasDir = mkdtempSync("/tmp/excaly-session-alias-");
    tempDirs.push(aliasDir);
    const link = join(aliasDir, "link.excalidraw");
    symlinkSync(realScene, link);
    const first = await h.coordinator.open(link, { cwd: h.cwd });
    assert.equal(first.ok, true);
    assert.equal(first.path, realScene);
    assert.equal(first.listener.outcome, "started");
    const second = await h.coordinator.open("scene.excalidraw", { cwd: h.cwd });
    assert.equal(second.ok, true);
    assert.equal(second.path, realScene);
    assert.equal(second.listener.outcome, "reused");
    assert.equal(second.cleanupTracked, true);
    assert.deepEqual(h.coordinator.cleanupPaths(), [realScene]);
    assert.equal(h.listener.watchCalls.length, 2);
    assert.equal(new Set(h.listener.watchCalls.map((call) => call.path)).size, 1);
    assert.equal(h.adapter.calls.length, 2);
    assert.equal(h.adapter.calls[0].args[3], realScene);
    assert.equal(h.adapter.calls[1].args[3], realScene);
  });
});

describe("createSessionCoordinator status, unwatch and close", () => {
  it("reports local watch status for one or all paths and always includes the non-registration notice", async () => {
    const h = setup();
    const a = await h.coordinator.open("a.excalidraw", { cwd: h.cwd });
    const b = await h.coordinator.open("b.excalidraw", { cwd: h.cwd });
    const pathA = a.path;
    const pathB = b.path;
    const all = h.coordinator.watchStatus(undefined, { cwd: h.cwd });
    assert.equal(all.ok, true);
    assert.equal(all.scope, "all");
    assert.equal(all.notice, WATCH_STATUS_NOTICE);
    assert.deepEqual(all.watches.map((status) => status.path), [pathA, pathB].sort());
    assert.deepEqual(all.cleanupPaths, [pathA, pathB].sort());
    assert.equal(all.cleanupTracked, undefined);

    h.listener.statusesMap.set(pathB, {
      path: pathB,
      state: "failed",
      reason: "invalid-payload",
      detail: "bad payload http://127.0.0.1/?token=secret-listener-token",
    });
    await h.coordinator.unwatch("a.excalidraw", { cwd: h.cwd });
    const one = h.coordinator.watchStatus("b.excalidraw", { cwd: h.cwd });
    assert.equal(one.ok, true);
    assert.equal(one.scope, "path");
    assert.equal(one.path, pathB);
    assert.equal(one.cleanupTracked, true);
    assert.equal(one.watches.length, 1);
    assert.equal(one.watches[0].state, "failed");
    assert.match(one.watches[0].detail ?? "", /\[redacted excaly URL\]/);
    assertNoSecret(one);
    const stoppedA = h.coordinator.watchStatus("a.excalidraw", { cwd: h.cwd });
    assert.equal(stoppedA.watches[0].state, "stopped");
    assert.equal(stoppedA.watches[0].reason, "unwatch");

    const untracked = h.coordinator.watchStatus("never-opened.excalidraw", { cwd: h.cwd });
    assert.equal(untracked.ok, true);
    assert.equal(untracked.watches.length, 0);
    assert.equal(untracked.cleanupTracked, false);
    const invalid = h.coordinator.watchStatus("", { cwd: h.cwd });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.scope, "path");
    assert.match(invalid.error ?? "", /must not be blank/);
  });

  it("unwatch stops only the target listener, clears only its pending feedback, retains cleanup and allows reopening", async () => {
    const h = setup();
    const a = await h.coordinator.open("a.excalidraw", { cwd: h.cwd });
    const b = await h.coordinator.open("b.excalidraw", { cwd: h.cwd });
    assert.equal(h.delivery.enqueuePath(a.path), true);
    assert.equal(h.delivery.enqueuePath(a.path), true);
    assert.equal(h.delivery.enqueuePath(b.path), true);

    const result = await h.coordinator.unwatch("a.excalidraw", { cwd: h.cwd });
    assert.equal(result.ok, true);
    assert.equal(result.path, a.path);
    assert.equal(result.stopped, true);
    assert.equal(result.status?.state, "stopped");
    assert.equal(result.status?.reason, "unwatch");
    assert.equal(result.discarded, 2);
    assert.equal(result.cleanupTracked, true);
    assert.deepEqual(h.delivery.pendingPaths(), [b.path]);
    assert.deepEqual(h.coordinator.cleanupPaths(), [a.path, b.path].sort());
    assert.equal(h.listener.statusesMap.get(a.path)?.state, "stopped");
    assert.equal(h.listener.statusesMap.get(b.path)?.state, "watching");

    const again = await h.coordinator.unwatch("a.excalidraw", { cwd: h.cwd });
    assert.equal(again.ok, true);
    assert.equal(again.stopped, true);
    assert.equal(again.status?.state, "stopped");
    assert.equal(again.discarded, 0);

    const reopened = await h.coordinator.open("a.excalidraw", { cwd: h.cwd });
    assert.equal(reopened.ok, true);
    assert.equal(reopened.listener.outcome, "started");
    assert.equal(h.listener.statusesMap.get(a.path)?.state, "watching");
    assert.equal(h.listener.statusesMap.get(b.path)?.state, "watching");
    assert.deepEqual(h.coordinator.cleanupPaths(), [a.path, b.path].sort());
  });

  it("close stops the listener, clears pending feedback, releases cleanup on success and runs close by canonical path", async () => {
    const h = setup();
    const opened = await h.coordinator.open("scene.excalidraw", { cwd: h.cwd });
    h.delivery.enqueuePath(opened.path);
    h.delivery.enqueuePath(opened.path);
    const signal = new AbortController().signal;
    const result = await h.coordinator.close("scene.excalidraw", { cwd: h.cwd, signal });
    assert.equal(result.ok, true);
    assert.equal(result.path, opened.path);
    assert.equal(result.stoppedListener, true);
    assert.equal(result.status?.state, "stopped");
    assert.equal(result.status?.reason, "closed");
    assert.equal(result.discarded, 2);
    assert.equal(result.server.ok, true);
    assert.equal(result.server.outcome, "closed");
    assert.equal(result.cleanupTracked, false);
    assert.deepEqual(h.coordinator.cleanupPaths(), []);
    assert.equal(h.delivery.api.pendingCount(), 0);
    const closeCall = h.adapter.calls.find((call) => call.args[0] === "close");
    assert.ok(closeCall);
    assert.deepEqual(closeCall.args, ["close", "--", opened.path]);
    assert.equal(closeCall.options.cwd, h.cwd);
    assert.equal(closeCall.options.timeoutMs, 5678);
    assert.equal(closeCall.options.signal, signal);
  });

  it("retains cleanup responsibility when close fails, sanitizes diagnostics and retries on shutdown", async () => {
    let closeAttempt = 0;
    const h = setup();
    const opened = await h.coordinator.open("scene.excalidraw", { cwd: h.cwd });
    h.delivery.enqueuePath(opened.path);
    h.adapter.setHandler((args, options) => {
      if (args[0] === "close") {
        closeAttempt += 1;
        return closeAttempt === 1
          ? okOutcome(1, "", "close failed http://127.0.0.1/?token=secret-close-token")
          : okOutcome(0, "", "");
      }
      return defaultRunHandler(args, options);
    });
    const failed = await h.coordinator.close("scene.excalidraw", { cwd: h.cwd });
    assert.equal(failed.ok, false);
    assert.equal(failed.server.ok, false);
    assert.equal(failed.server.outcome, "failed");
    assert.match(failed.server.message ?? "", /\[redacted excaly URL\]/);
    assert.equal(failed.stoppedListener, true);
    assert.equal(failed.discarded, 1);
    assert.equal(failed.cleanupTracked, true);
    assert.deepEqual(h.coordinator.cleanupPaths(), [opened.path]);
    assert.equal(h.listener.statusesMap.get(opened.path)?.state, "stopped");
    assertNoSecret(failed);

    const report = await h.coordinator.shutdown("quit");
    assert.equal(closeAttempt, 2);
    assert.deepEqual(report.closed, [opened.path]);
    assert.deepEqual(report.failures, []);
    assert.deepEqual(h.coordinator.cleanupPaths(), []);
  });

  it("rejects close and unwatch path errors and disposed mutations without spawning", async () => {
    const h = setup();
    const invalidClose = await h.coordinator.close("", { cwd: h.cwd });
    assert.equal(invalidClose.ok, false);
    assert.equal(invalidClose.server.outcome, "skipped");
    const invalidUnwatch = await h.coordinator.unwatch("", { cwd: h.cwd });
    assert.equal(invalidUnwatch.ok, false);
    assert.equal(h.adapter.calls.length, 0);

    await h.coordinator.shutdown("quit");
    const disposedClose = await h.coordinator.close("scene.excalidraw", { cwd: h.cwd });
    assert.equal(disposedClose.ok, false);
    assert.equal(disposedClose.server.outcome, "skipped");
    const disposedUnwatch = await h.coordinator.unwatch("scene.excalidraw", { cwd: h.cwd });
    assert.equal(disposedUnwatch.ok, false);
    assert.equal(h.adapter.calls.filter((call) => call.args[0] === "close").length, 0);
  });
});

describe("createSessionCoordinator shutdown", () => {
  it("marks disposed before teardown, shares concurrent shutdown, closes in parallel and reports independent failures", async () => {
    const h = setup();
    const a = await h.coordinator.open("a.excalidraw", { cwd: h.cwd });
    const b = await h.coordinator.open("b.excalidraw", { cwd: h.cwd });
    const c = await h.coordinator.open("c.excalidraw", { cwd: h.cwd });
    h.delivery.enqueuePath(a.path);
    h.delivery.enqueuePath(b.path);

    const closeCalls: string[] = [];
    const resolvers = new Map<string, (outcome: ProcessOutcome) => void>();
    h.adapter.setHandler((args, options, call) => {
      if (args[0] !== "close") return defaultRunHandler(args, options);
      const path = args[2];
      closeCalls.push(path);
      h.order.push(`adapter.close.start:${path}`);
      return new Promise<ProcessOutcome>((resolve) => {
        resolvers.set(path, resolve);
      });
    });

    const orderStart = h.order.length;
    const first = h.coordinator.shutdown("quit");
    const second = h.coordinator.shutdown("quit");
    assert.equal(first, second);
    assert.equal(h.coordinator.isDisposed(), true);
    assert.equal(h.delivery.calls.dispose, 1);
    await until(() => closeCalls.length === 3, "parallel close attempts");
    const shutdownOrder = h.order.slice(orderStart);
    assert.equal(shutdownOrder[0], "delivery.dispose");
    const disposeIndex = shutdownOrder.indexOf("delivery.dispose");
    const firstStopIndex = shutdownOrder.indexOf("listener.stopAll:quit");
    const firstCloseIndex = shutdownOrder.findIndex((entry) => entry.startsWith("adapter.close.start:"));
    assert.ok(disposeIndex >= 0 && disposeIndex < firstStopIndex && firstStopIndex < firstCloseIndex);
    assert.deepEqual([...closeCalls].sort(), [a.path, b.path, c.path].sort());

    resolvers.get(a.path)?.(okOutcome(0, "", ""));
    resolvers.get(b.path)?.(okOutcome(1, "", "b failed http://127.0.0.1/?token=secret-close-token"));
    resolvers.get(c.path)?.(okOutcome(1, "", "c failed independently"));
    const [report, secondReport] = await Promise.all([first, second]);
    assert.deepEqual(report, secondReport);
    assert.equal(report.reason, "quit");
    assert.equal(report.discarded, 2);
    assert.deepEqual(report.closed, [a.path]);
    assert.deepEqual(report.failures, [
      { path: b.path, error: "b failed [redacted excaly URL]" },
      { path: c.path, error: "c failed independently" },
    ]);
    assert.deepEqual(report.remaining, [b.path, c.path].sort());
    assert.deepEqual(h.coordinator.cleanupPaths(), [b.path, c.path].sort());
    assert.equal(closeCalls.length, 3);
    assert.equal(h.delivery.calls.dispose, 1);
    assert.equal(h.listener.stopAllCalls.filter((reason) => reason === "quit").length, 2);
    assertNoSecret(report);
  });

  it("awaits a late in-flight open, enrolls and closes it without starting a listener, and rejects later opens", async () => {
    let resolveOpen: ((outcome: ProcessOutcome) => void) | undefined;
    const h = setup({
      run: (args, options) => {
        if (args[0] !== "open") return defaultRunHandler(args, options);
        return new Promise<ProcessOutcome>((resolve) => {
          resolveOpen = resolve;
        });
      },
    });
    const openPromise = h.coordinator.open("late.excalidraw", { cwd: h.cwd });
    await until(() => resolveOpen !== undefined, "open command started");
    const shutdownPromise = h.coordinator.shutdown("reload");
    assert.equal(h.coordinator.isDisposed(), true);
    assert.equal(h.listener.statusesMap.size, 0);

    const latePath = join(realpathSync(h.cwd), "late.excalidraw");
    writeFileSync(latePath, '{"type":"excalidraw","elements":[]}\n');
    resolveOpen?.(okOutcome(0, "http://127.0.0.1/?token=secret-open-token\n", ""));
    const openResult: OpenSessionResult = await openPromise;
    assert.equal(openResult.ok, false);
    assert.equal(openResult.server.ok, true);
    assert.equal(openResult.listener.outcome, "skipped");
    assert.equal(openResult.cleanupTracked, true);
    assertNoSecret(openResult);

    const report = await shutdownPromise;
    assert.equal(h.listener.watchCalls.length, 0);
    assert.deepEqual(report.closed, [latePath]);
    assert.deepEqual(h.coordinator.cleanupPaths(), []);
    const closeCall = h.adapter.calls.find((call) => call.args[0] === "close");
    assert.ok(closeCall);
    assert.deepEqual(closeCall.args, ["close", "--", latePath]);

    const afterDisposed = await h.coordinator.open("other.excalidraw", { cwd: h.cwd });
    assert.equal(afterDisposed.ok, false);
    assert.equal(afterDisposed.server.outcome, "skipped");
    assert.equal(h.adapter.calls.filter((call) => call.args[0] === "open").length, 1);
  });

  it("stops a watcher created by an in-flight open that races shutdown", async () => {
    let resolveWatch: ((result: WatchStartResult) => void) | undefined;
    const h = setup({
      watch: () =>
        new Promise<WatchStartResult>((resolve) => {
          resolveWatch = resolve;
        }),
    });
    const openPromise = h.coordinator.open("race.excalidraw", { cwd: h.cwd });
    await until(() => h.listener.watchCalls.length === 1 && resolveWatch !== undefined, "listener watch started");
    const shutdownPromise = h.coordinator.shutdown("resume");
    assert.equal(h.coordinator.isDisposed(), true);
    const canonical = realpathSync(join(h.cwd, "race.excalidraw"));
    resolveWatch?.({ ok: true, outcome: "started", status: { path: canonical, state: "watching" } });
    const openResult = await openPromise;
    assert.equal(openResult.ok, false);
    assert.equal(openResult.server.ok, true);
    assert.equal(openResult.listener.outcome, "skipped");
    assert.equal(openResult.cleanupTracked, true);
    assert.ok(h.listener.stopCanonicalCalls.some((call) => call.path === canonical && call.reason === "session-shutdown"));
    const report = await shutdownPromise;
    assert.deepEqual(report.closed, [canonical]);
    assert.notEqual(h.listener.statusesMap.get(canonical)?.state, "watching");
    assert.deepEqual(h.coordinator.cleanupPaths(), []);
  });

  it("reports listener stop failures independently while still closing servers", async () => {
    const h = setup();
    const opened = await h.coordinator.open("scene.excalidraw", { cwd: h.cwd });
    const originalStopAll = h.listener.listener.stopAll;
    let stopCalls = 0;
    h.listener.listener.stopAll = async (reason) => {
      stopCalls += 1;
      if (stopCalls === 1) throw new Error("stop failed http://127.0.0.1/?token=secret-listener-token");
      await originalStopAll(reason);
    };
    const report = await h.coordinator.shutdown("quit");
    assert.equal(report.listenerError, "stop failed [redacted excaly URL]");
    assert.deepEqual(report.closed, [opened.path]);
    assert.deepEqual(report.failures, []);
    assert.ok(h.warnings.some((warning) => warning.includes("[redacted excaly URL]")));
    assertNoSecret(report);
  });
});
