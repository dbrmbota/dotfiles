import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  createSessionToolDefinitions,
  EXCALY_NAMESPACE,
  registerSessionTools,
  SESSION_TOOL_NAMES,
} from "./tools.ts";
import type {
  CloseSessionResult,
  OpenSessionResult,
  SessionCoordinator,
  UnwatchResult,
  WatchStatusResult,
} from "./session.ts";
import { WATCH_STATUS_NOTICE } from "./session.ts";
import type { WatchStatus } from "./listener.ts";

const SECRET_URL = "http://127.0.0.1:4321/?token=secret-tool-token";

interface CoordinatorCalls {
  open: Array<{ rawPath: string; cwd: string; signal?: AbortSignal }>;
  close: Array<{ rawPath: string; cwd: string; signal?: AbortSignal }>;
  unwatch: Array<{ rawPath: string; cwd: string }>;
  watchStatus: Array<{ rawPath: string | undefined; cwd: string }>;
}

function makeCoordinator() {
  const calls: CoordinatorCalls = { open: [], close: [], unwatch: [], watchStatus: [] };
  const handlers: {
    open: (rawPath: string, options: { cwd: string; signal?: AbortSignal }) => Promise<OpenSessionResult>;
    close: (rawPath: string, options: { cwd: string; signal?: AbortSignal }) => Promise<CloseSessionResult>;
    unwatch: (rawPath: string, options: { cwd: string }) => Promise<UnwatchResult>;
    watchStatus: (rawPath: string | undefined, options: { cwd: string }) => WatchStatusResult;
  } = {
    open: async () => openResult(),
    close: async () => closeResult(),
    unwatch: async () => unwatchResult(),
    watchStatus: () => statusResult(),
  };
  const coordinator: SessionCoordinator = {
    open(rawPath, options) {
      calls.open.push({ rawPath, ...options });
      return handlers.open(rawPath, options);
    },
    close(rawPath, options) {
      calls.close.push({ rawPath, ...options });
      return handlers.close(rawPath, options);
    },
    unwatch(rawPath, options) {
      calls.unwatch.push({ rawPath, ...options });
      return handlers.unwatch(rawPath, options);
    },
    watchStatus(rawPath, options) {
      calls.watchStatus.push({ rawPath, ...options });
      return handlers.watchStatus(rawPath, options);
    },
    cleanupPaths: () => [],
    isDisposed: () => false,
    shutdown: async (reason = "session-shutdown") => ({
      reason,
      discarded: 0,
      closed: [],
      failures: [],
      remaining: [],
    }),
  };
  return { coordinator, calls, handlers };
}

function openResult(overrides: Partial<OpenSessionResult> = {}): OpenSessionResult {
  return {
    ok: true,
    path: "/tmp/scene.excalidraw",
    server: { ok: true, outcome: "ready" },
    listener: {
      ok: true,
      outcome: "started",
      status: { path: "/tmp/scene.excalidraw", state: "watching" },
    },
    cleanupTracked: true,
    ...overrides,
  };
}

function closeResult(overrides: Partial<CloseSessionResult> = {}): CloseSessionResult {
  return {
    ok: true,
    path: "/tmp/scene.excalidraw",
    stoppedListener: true,
    status: { path: "/tmp/scene.excalidraw", state: "stopped", reason: "closed" },
    discarded: 1,
    server: { ok: true, outcome: "closed" },
    cleanupTracked: false,
    ...overrides,
  };
}

function unwatchResult(overrides: Partial<UnwatchResult> = {}): UnwatchResult {
  return {
    ok: true,
    path: "/tmp/scene.excalidraw",
    stopped: true,
    status: { path: "/tmp/scene.excalidraw", state: "stopped", reason: "unwatch" },
    discarded: 1,
    cleanupTracked: true,
    ...overrides,
  };
}

function statusResult(overrides: Partial<WatchStatusResult> = {}): WatchStatusResult {
  return {
    ok: true,
    scope: "all",
    watches: [{ path: "/tmp/scene.excalidraw", state: "watching" }],
    cleanupPaths: ["/tmp/scene.excalidraw"],
    notice: WATCH_STATUS_NOTICE,
    ...overrides,
  };
}

function setup(inputCoordinator?: SessionCoordinator) {
  const fake = inputCoordinator ?? makeCoordinator().coordinator;
  const registered: ToolDefinition[] = [];
  const pi = {
    registerTool(definition: ToolDefinition) {
      registered.push(definition);
    },
  } as unknown as ExtensionAPI;
  registerSessionTools(pi, { coordinator: fake });
  const byName = new Map(registered.map((definition) => [definition.name, definition]));
  return { registered, byName, pi };
}

function makeCtx(mode = "tui", cwd = "/tmp/work"): ExtensionToolContext {
  return {
    mode,
    cwd,
    hasUI: mode !== "print",
    isIdle: () => true,
  } as unknown as ExtensionToolContext;
}

async function callTool(
  definition: ToolDefinition,
  params: Record<string, unknown>,
  ctx = makeCtx(),
  signal?: AbortSignal,
) {
  return await (definition.execute as unknown as (...args: unknown[]) => Promise<any>)(
    "call-1",
    params,
    signal,
    undefined,
    ctx,
  );
}

let ajvPromise: Promise<any> | undefined;
async function assertMatchesOutputSchema(definition: ToolDefinition, result: any): Promise<void> {
  if (!ajvPromise) {
    ajvPromise = import("ajv/dist/2020.js").then((module) => {
      const runtime = module as unknown as { default?: new (opts?: unknown) => any; Ajv2020?: new (opts?: unknown) => any };
      const Ctor = runtime.default ?? runtime.Ajv2020;
      return new Ctor!({ allErrors: false, strict: false });
    });
  }
  const ajv = await ajvPromise;
  const validate = ajv.compile(definition.outputSchema);
  assert.equal(validate(result.structuredContent), true, JSON.stringify(validate.errors));
}

function assertResultShape(result: any): void {
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  assert.equal(typeof result.content[0].text, "string");
  assert.notEqual(result.structuredContent, undefined);
  assert.deepEqual(result.details, result.structuredContent);
  assert.ok(!JSON.stringify(result).includes("secret-tool-token"));
}

describe("session tool registration", () => {
  it("registers exactly open, watch_status, unwatch and close under the excaly namespace", () => {
    const h = setup();
    assert.deepEqual([...h.byName.keys()], [...SESSION_TOOL_NAMES]);
    assert.deepEqual(h.registered.map((tool) => tool.name), [
      "excaly_open",
      "excaly_watch_status",
      "excaly_unwatch",
      "excaly_close",
    ]);
    for (const tool of h.registered) {
      assert.equal(tool.namespace?.name, "excaly");
      assert.equal(tool.namespace?.description, EXCALY_NAMESPACE.description);
      assert.equal(tool.executionMode, "sequential");
      assert.equal(tool.parameters.type, "object");
      assert.ok(tool.parameters.properties?.path);
      assert.equal(tool.parameters.properties.path.type, "string");
      assert.equal(tool.outputSchema?.type, "object");
      assert.ok(tool.description.length > 20);
    }
    assert.deepEqual((h.byName.get("excaly_open")!.parameters as any).required, ["path"]);
    assert.deepEqual((h.byName.get("excaly_unwatch")!.parameters as any).required, ["path"]);
    assert.deepEqual((h.byName.get("excaly_close")!.parameters as any).required, ["path"]);
    assert.equal((h.byName.get("excaly_watch_status")!.parameters as any).required, undefined);
    assert.equal(h.byName.get("excaly_watch_status")!.annotations?.readOnlyHint, true);
    for (const name of ["excaly_open", "excaly_unwatch", "excaly_close"] as const) {
      assert.equal(h.byName.get(name)!.annotations?.readOnlyHint, false);
    }
    assert.deepEqual(
      createSessionToolDefinitions({ coordinator: makeCoordinator().coordinator }).map((tool) => tool.name),
      [...SESSION_TOOL_NAMES],
    );
  });
});

describe("session tool TUI guard", () => {
  for (const mode of ["print", "json", "rpc"] as const) {
    it(`rejects every session tool in ${mode} mode before coordinator calls`, async () => {
      const fake = makeCoordinator();
      const h = setup(fake.coordinator);
      const ctx = makeCtx(mode);
      for (const name of SESSION_TOOL_NAMES) {
        const definition = h.byName.get(name)!;
        const params = name === "excaly_watch_status" ? {} : { path: "scene.excalidraw" };
        const result = await callTool(definition, params, ctx);
        assert.equal(result.isError, true);
        assert.equal(result.structuredContent.ok, false);
        assert.match(result.structuredContent.error, /requires TUI mode/);
        assert.match(result.content[0].text, /requires TUI mode/);
        assertResultShape(result);
        await assertMatchesOutputSchema(definition, result);
      }
      assert.deepEqual(fake.calls, { open: [], close: [], unwatch: [], watchStatus: [] });
    });
  }
});

describe("session tool results", () => {
  it("open reports server and listener separately and passes path/cwd/signal", async () => {
    const fake = makeCoordinator();
    const h = setup(fake.coordinator);
    const signal = new AbortController().signal;
    const result = await callTool(
      h.byName.get("excaly_open")!,
      { path: "relative.excalidraw" },
      makeCtx("tui", "/tmp/work"),
      signal,
    );
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.server.outcome, "ready");
    assert.equal(result.structuredContent.listener.outcome, "started");
    assert.equal(result.structuredContent.cleanupTracked, true);
    assert.match(result.content[0].text, /Opened \/tmp\/scene.excalidraw: server ready/);
    assert.match(result.content[0].text, /listener started \(watching\)/);
    assert.match(result.content[0].text, /cleanup tracked for shutdown/);
    assert.deepEqual(fake.calls.open, [{ rawPath: "relative.excalidraw", cwd: "/tmp/work", signal }]);
    assertResultShape(result);
    await assertMatchesOutputSchema(h.byName.get("excaly_open")!, result);
  });

  it("open keeps server success and cleanup tracking visible when listener fails", async () => {
    const fake = makeCoordinator();
    fake.handlers.open = async () =>
      openResult({
        ok: false,
        listener: { ok: false, outcome: "failed", error: "cannot subscribe" },
        error: "server ready but listener failed: cannot subscribe",
      });
    const h = setup(fake.coordinator);
    const result = await callTool(h.byName.get("excaly_open")!, { path: "scene.excalidraw" });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.ok, false);
    assert.equal(result.structuredContent.server.ok, true);
    assert.equal(result.structuredContent.server.outcome, "ready");
    assert.equal(result.structuredContent.listener.ok, false);
    assert.equal(result.structuredContent.listener.outcome, "failed");
    assert.equal(result.structuredContent.cleanupTracked, true);
    assert.match(result.content[0].text, /server ready/);
    assert.match(result.content[0].text, /listener failed: cannot subscribe/);
    assert.match(result.content[0].text, /cleanup tracked for shutdown/);
    assert.match(result.content[0].text, /reopen to resubscribe/);
    assertResultShape(result);
    await assertMatchesOutputSchema(h.byName.get("excaly_open")!, result);
  });

  it("open failure and listener rejection return structured errors with isError", async () => {
    const fake = makeCoordinator();
    fake.handlers.open = async () =>
      openResult({
        ok: false,
        server: { ok: false, outcome: "failed", message: "open failed" },
        listener: { ok: false, outcome: "skipped", error: "server open failed" },
        cleanupTracked: false,
        error: "open failed",
      });
    const h = setup(fake.coordinator);
    const result = await callTool(h.byName.get("excaly_open")!, { path: "scene.excalidraw" });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.server.outcome, "failed");
    assert.equal(result.structuredContent.cleanupTracked, false);
    assert.match(result.content[0].text, /Failed to open/);
    assertResultShape(result);
    await assertMatchesOutputSchema(h.byName.get("excaly_open")!, result);
  });

  it("watch_status supports one or all watches and always carries the local-only notice", async () => {
    const fake = makeCoordinator();
    const failed: WatchStatus = {
      path: "/tmp/b.excalidraw",
      state: "failed",
      reason: "invalid-payload",
      detail: "bad payload",
    };
    fake.handlers.watchStatus = (path) =>
      path === undefined
        ? statusResult({
            watches: [{ path: "/tmp/a.excalidraw", state: "watching" }, failed],
            cleanupPaths: ["/tmp/a.excalidraw", "/tmp/b.excalidraw"],
          })
        : statusResult({
            scope: "path",
            path: "/tmp/a.excalidraw",
            watches: [{ path: "/tmp/a.excalidraw", state: "watching" }],
            cleanupPaths: ["/tmp/a.excalidraw"],
            cleanupTracked: true,
          });
    const h = setup(fake.coordinator);
    const all = await callTool(h.byName.get("excaly_watch_status")!, {}, makeCtx("tui", "/tmp/work"));
    assert.equal(all.isError, undefined);
    assert.equal(all.structuredContent.scope, "all");
    assert.equal(all.structuredContent.watches.length, 2);
    assert.equal(all.structuredContent.cleanupPaths.length, 2);
    assert.match(all.content[0].text, /Local Excaly watches/);
    assert.match(all.content[0].text, /\/tmp\/a.excalidraw is watching/);
    assert.match(all.content[0].text, /\/tmp\/b.excalidraw is failed \(invalid-payload\): bad payload/);
    assert.match(all.content[0].text, /Local listener state only; does not prove server-side review registration/);
    assertResultShape(all);
    await assertMatchesOutputSchema(h.byName.get("excaly_watch_status")!, all);

    const one = await callTool(h.byName.get("excaly_watch_status")!, { path: "a.excalidraw" });
    assert.equal(one.structuredContent.scope, "path");
    assert.equal(one.structuredContent.path, "/tmp/a.excalidraw");
    assert.equal(one.structuredContent.cleanupTracked, true);
    assert.match(one.content[0].text, /cleanup responsibility retained/);
    assertResultShape(one);
    await assertMatchesOutputSchema(h.byName.get("excaly_watch_status")!, one);
    assert.deepEqual(fake.calls.watchStatus, [
      { rawPath: undefined, cwd: "/tmp/work" },
      { rawPath: "a.excalidraw", cwd: "/tmp/work" },
    ]);
  });

  it("watch_status returns a structured error on failure", async () => {
    const fake = makeCoordinator();
    fake.handlers.watchStatus = () =>
      statusResult({
        ok: false,
        scope: "path",
        path: "",
        watches: [],
        cleanupPaths: [],
        error: "scene path must not be blank",
      });
    const h = setup(fake.coordinator);
    const result = await callTool(h.byName.get("excaly_watch_status")!, { path: "" });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.ok, false);
    assert.match(result.content[0].text, /Failed to query watch status/);
    assertResultShape(result);
    await assertMatchesOutputSchema(h.byName.get("excaly_watch_status")!, result);
  });

  it("unwatch reports stop, discard and retained cleanup", async () => {
    const fake = makeCoordinator();
    fake.handlers.unwatch = async () =>
      unwatchResult({ discarded: 2, cleanupTracked: true });
    const h = setup(fake.coordinator);
    const result = await callTool(h.byName.get("excaly_unwatch")!, { path: "scene.excalidraw" });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.stopped, true);
    assert.equal(result.structuredContent.discarded, 2);
    assert.equal(result.structuredContent.cleanupTracked, true);
    assert.match(result.content[0].text, /Unwatched \/tmp\/scene.excalidraw: listener stopped/);
    assert.match(result.content[0].text, /discarded 2 pending reviews/);
    assert.match(result.content[0].text, /cleanup responsibility retained/);
    assert.deepEqual(fake.calls.unwatch, [{ rawPath: "scene.excalidraw", cwd: "/tmp/work" }]);
    assertResultShape(result);
    await assertMatchesOutputSchema(h.byName.get("excaly_unwatch")!, result);

    fake.handlers.unwatch = async () =>
      unwatchResult({
        ok: false,
        stopped: false,
        discarded: 0,
        status: undefined,
        error: "scene path must not be blank",
      });
    const failed = await callTool(h.byName.get("excaly_unwatch")!, { path: "" });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /Failed to unwatch/);
    assertResultShape(failed);
    await assertMatchesOutputSchema(h.byName.get("excaly_unwatch")!, failed);
  });

  it("close reports released cleanup on success and retained cleanup with isError on failure", async () => {
    const fake = makeCoordinator();
    const h = setup(fake.coordinator);
    const signal = new AbortController().signal;
    const ok = await callTool(
      h.byName.get("excaly_close")!,
      { path: "scene.excalidraw" },
      makeCtx("tui", "/tmp/work"),
      signal,
    );
    assert.equal(ok.isError, undefined);
    assert.equal(ok.structuredContent.server.outcome, "closed");
    assert.equal(ok.structuredContent.cleanupTracked, false);
    assert.match(ok.content[0].text, /Closed \/tmp\/scene.excalidraw: server closed/);
    assert.match(ok.content[0].text, /cleanup responsibility released/);
    assert.deepEqual(fake.calls.close, [{ rawPath: "scene.excalidraw", cwd: "/tmp/work", signal }]);
    assertResultShape(ok);
    await assertMatchesOutputSchema(h.byName.get("excaly_close")!, ok);

    fake.handlers.close = async () =>
      closeResult({
        ok: false,
        server: { ok: false, outcome: "failed", message: "close failed" },
        cleanupTracked: true,
        error: "close failed",
      });
    const failed = await callTool(h.byName.get("excaly_close")!, { path: "scene.excalidraw" });
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent.cleanupTracked, true);
    assert.equal(failed.structuredContent.server.outcome, "failed");
    assert.match(failed.content[0].text, /Close failed for \/tmp\/scene.excalidraw: close failed/);
    assert.match(failed.content[0].text, /cleanup responsibility retained for shutdown retry/);
    assertResultShape(failed);
    await assertMatchesOutputSchema(h.byName.get("excaly_close")!, failed);
  });

  it("redacts authenticated URLs from content and structured results", async () => {
    const fake = makeCoordinator();
    fake.handlers.open = async () =>
      openResult({
        ok: false,
        server: { ok: true, outcome: "ready", message: `open warning ${SECRET_URL}` },
        listener: { ok: false, outcome: "failed", error: `listener failed ${SECRET_URL}` },
        error: `listener failed ${SECRET_URL}`,
      });
    const h = setup(fake.coordinator);
    const result = await callTool(h.byName.get("excaly_open")!, { path: "scene.excalidraw" });
    assert.match(result.content[0].text, /\[redacted excaly URL\]/);
    assert.match(result.structuredContent.listener.error, /\[redacted excaly URL\]/);
    assert.match(result.structuredContent.server.message, /\[redacted excaly URL\]/);
    assertResultShape(result);
    await assertMatchesOutputSchema(h.byName.get("excaly_open")!, result);
  });
});
