import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  createRenderToolDefinitions,
  RENDER_TOOL_NAME,
  RENDER_TOOL_NAMES,
  registerRenderTools,
} from "./render-tools.ts";
import type { PermissionCheckResultLike, PermissionServiceLike } from "./export-policy.ts";
import { MAX_RENDER_TIMEOUT_MS } from "./cli.ts";

const SECRET_URL = "http://127.0.0.1:4321/?token=secret-render-token";
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]);
const SVG_BYTES = Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>\n");

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync("/tmp/excaly-render-test-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface RenderCall {
  path: string;
  output: string;
  options: any;
}

function makeAdapter(handler?: (call: RenderCall) => Promise<any> | any) {
  const calls: RenderCall[] = [];
  const control = {
    calls,
    handler:
      handler ??
      ((call: RenderCall) => {
        if (call.output.toLowerCase().endsWith(".svg")) {
          writeFileSync(call.output, SVG_BYTES);
          return { ok: true, value: { path: call.output, format: "svg", width: 320, height: 200 }, exitCode: 0, stderr: "" };
        }
        writeFileSync(call.output, PNG_BYTES);
        return { ok: true, value: { path: call.output, format: "png", width: 640, height: 480 }, exitCode: 0, stderr: "" };
      }),
  };
  const adapter = {
    render(path: string, output: string, options: any) {
      const call = { path, output, options };
      calls.push(call);
      return Promise.resolve(control.handler(call));
    },
  };
  return { adapter, control, calls };
}

function makeQueue(order: string[] = []) {
  const calls: string[] = [];
  const fileMutationQueue = async <T>(target: string, fn: () => Promise<T>): Promise<T> => {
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

function makePolicy(states: Record<string, PermissionCheckResultLike> = {}) {
  const calls: Array<{ surface: string; value?: string }> = [];
  const service: PermissionServiceLike = {
    checkPermission(surface, value) {
      calls.push({ surface, ...(value !== undefined ? { value } : {}) });
      return states[surface] ?? { state: "allow" };
    },
  };
  return { service, calls };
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

function setup(options: {
  renderHandler?: (call: RenderCall) => Promise<any> | any;
  policyStates?: Record<string, PermissionCheckResultLike>;
  resolveService?: (sessionId: string) => PermissionServiceLike | undefined;
} = {}) {
  const cwd = tempDir();
  const scenePath = join(cwd, "scene.excalidraw");
  writeFileSync(scenePath, '{"type":"excalidraw","elements":[]}\n');
  const canonicalScene = realpathSync(scenePath);
  const canonicalCwd = realpathSync(cwd);
  const order: string[] = [];
  const adapter = makeAdapter(options.renderHandler);
  const queue = makeQueue(order);
  const policy = makePolicy(options.policyStates);
  const resolverCalls: string[] = [];
  const resolveService =
    options.resolveService ??
    ((sessionId: string) => {
      resolverCalls.push(sessionId);
      return policy.service;
    });
  const definitions = createRenderToolDefinitions({
    adapter: adapter.adapter,
    fileMutationQueue: queue.fileMutationQueue,
    resolvePermissions: resolveService,
  });
  const registered: ToolDefinition[] = [];
  const pi = { registerTool(definition: ToolDefinition) { registered.push(definition); } } as unknown as ExtensionAPI;
  registerRenderTools(pi, {
    adapter: adapter.adapter,
    fileMutationQueue: queue.fileMutationQueue,
    resolvePermissions: resolveService,
  });
  const definition = definitions[0];
  return {
    cwd,
    canonicalCwd,
    scenePath: canonicalScene,
    order,
    adapter,
    queue,
    policy,
    resolverCalls,
    definition,
    registered,
    byName: new Map(registered.map((tool) => [tool.name, tool])),
  };
}

function makeCtx(
  cwd: string,
  options: {
    mode?: "tui" | "rpc" | "json" | "print";
    hasUI?: boolean;
    sessionId?: string | undefined;
    confirm?: "missing" | boolean | ((title: string, message: string) => boolean | Promise<boolean>);
  } = {},
) {
  const mode = options.mode ?? "tui";
  const hasUI = options.hasUI ?? (mode === "tui" || mode === "rpc");
  const confirmCalls: Array<{ title: string; message: string }> = [];
  const ui: Record<string, unknown> = {
    notify() {},
  };
  if (options.confirm !== "missing") {
    ui.confirm = async (title: string, message: string) => {
      confirmCalls.push({ title, message });
      if (typeof options.confirm === "function") return await options.confirm(title, message);
      return options.confirm ?? true;
    };
  }
  const sessionId = "sessionId" in options ? options.sessionId : "session-1";
  const ctx = {
    mode,
    cwd,
    hasUI,
    isIdle: () => true,
    ui,
    sessionManager: { getSessionId: () => sessionId },
  } as unknown as ExtensionToolContext;
  return { ctx, confirmCalls };
}

async function callTool(definition: ToolDefinition, params: Record<string, unknown>, ctx: ExtensionToolContext, signal?: AbortSignal) {
  return await (definition.execute as unknown as (...args: unknown[]) => Promise<any>)(
    "call-1",
    params,
    signal,
    undefined,
    ctx,
  );
}

function assertResultCommon(result: any): void {
  assert.ok(Array.isArray(result.content));
  assert.ok(result.content.length >= 1);
  assert.equal(result.content[0].type, "text");
  assert.equal(typeof result.content[0].text, "string");
  assert.notEqual(result.structuredContent, undefined);
  assert.deepEqual(result.details, result.structuredContent);
  assert.ok(!JSON.stringify(result).includes("secret-render-token"));
}

function assertPngChannels(result: any, expectedData: string): void {
  assert.equal(result.content.length, 2);
  assert.deepEqual(result.content[1], { type: "image", data: expectedData, mimeType: "image/png" });
  assert.deepEqual(result.structuredContent.image, { type: "image", data: expectedData, mimeType: "image/png" });
}

describe("render tool registration", () => {
  it("registers exactly excaly_render under the excaly namespace", () => {
    const h = setup();
    assert.deepEqual([...h.byName.keys()], [...RENDER_TOOL_NAMES]);
    assert.equal(RENDER_TOOL_NAME, "excaly_render");
    const tool = h.byName.get("excaly_render")!;
    assert.equal(tool.namespace?.name, "excaly");
    assert.equal(tool.executionMode, "sequential");
    assert.equal(tool.annotations?.readOnlyHint, false);
    assert.equal(tool.parameters.type, "object");
    assert.deepEqual((tool.parameters as any).required, ["path"]);
    for (const key of ["path", "output", "frame", "elements", "scale", "background", "timeoutMs"]) {
      assert.ok((tool.parameters as any).properties[key], `missing parameter ${key}`);
    }
    assert.equal(tool.outputSchema?.type, "object");
    assert.match(tool.description, /temporary PNG preview/);
  });
});

describe("default PNG preview", () => {
  it("renders a private temp PNG, returns image in both channels, and removes the temp preview", async () => {
    const h = setup();
    const { ctx } = makeCtx(h.cwd);
    const signal = new AbortController().signal;
    const result = await callTool(h.definition, { path: "scene.excalidraw" }, ctx, signal);
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.path, h.scenePath);
    assert.equal(result.structuredContent.format, "png");
    assert.equal(result.structuredContent.width, 640);
    assert.equal(result.structuredContent.height, 480);
    assert.equal(result.structuredContent.managed, true);
    const expectedData = PNG_BYTES.toString("base64");
    assertPngChannels(result, expectedData);
    assert.match(result.content[0].text, /Rendered /);
    assert.match(result.content[0].text, /temporary preview cleaned up/);
    assertResultCommon(result);
    await assertMatchesOutputSchema(h.definition, result);

    assert.equal(h.adapter.calls.length, 1);
    const call = h.adapter.calls[0];
    assert.equal(call.path, h.scenePath);
    assert.match(call.output, /excaly-render-.*\/preview\.png$/);
    assert.equal(call.options.cwd, h.cwd);
    assert.equal(call.options.signal, signal);
    assert.equal(existsSync(call.output), false, "managed preview file must be removed");
    assert.equal(existsSync(dirname(call.output)), false, "managed preview directory must be removed");
    assert.equal(h.queue.calls.length, 0);
    assert.equal(h.policy.calls.length, 0);
    assert.equal(h.resolverCalls.length, 0);
  });

  it("forwards frame/elements/scale/background/timeout options", async () => {
    const h = setup();
    const { ctx } = makeCtx(h.cwd);
    await callTool(
      h.definition,
      { path: "scene.excalidraw", frame: "Flow", scale: 2, background: "transparent", timeoutMs: 5000 },
      ctx,
    );
    assert.deepEqual(h.adapter.calls[0].options, {
      cwd: h.cwd,
      frame: "Flow",
      scale: 2,
      background: "transparent",
      cliTimeoutMs: 5000,
    });
    const second = await callTool(h.definition, { path: "scene.excalidraw", elements: ["a", "b"] }, ctx);
    assert.equal(second.isError, undefined);
    assert.deepEqual(h.adapter.calls[1].options.elements, ["a", "b"]);
    assert.equal(h.adapter.calls[1].options.frame, undefined);
  });

  it("cleans up managed previews on adapter errors, timeout, unavailable browser, and read failure", async () => {
    const errorCases: Array<{ handler: (call: RenderCall) => any; kind: string }> = [
      {
        handler: (call) => {
          writeFileSync(call.output, "partial");
          return { ok: false, error: { kind: "timeout", message: "command timed out after 20000ms" }, stderr: "" };
        },
        kind: "timeout",
      },
      {
        handler: () => ({
          ok: false,
          error: { kind: "exit", message: "no local Chrome or Chromium browser found" },
          stderr: "no browser",
        }),
        kind: "exit",
      },
    ];
    for (const testCase of errorCases) {
      const h = setup({ renderHandler: testCase.handler });
      const { ctx } = makeCtx(h.cwd);
      const result = await callTool(h.definition, { path: "scene.excalidraw" }, ctx);
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.ok, false);
      assert.equal(result.structuredContent.error.kind, testCase.kind);
      assert.match(result.content[0].text, /Render failed/);
      assertResultCommon(result);
      await assertMatchesOutputSchema(h.definition, result);
      assert.equal(h.adapter.calls.length, 1);
      const output = h.adapter.calls[0].output;
      assert.equal(existsSync(output), false);
      assert.equal(existsSync(dirname(output)), false);
    }

    const readFailure = setup({
      renderHandler: () => ({
        ok: true,
        value: { path: "/missing/preview.png", format: "png", width: 10, height: 10 },
        exitCode: 0,
        stderr: "",
      }),
    });
    const { ctx } = makeCtx(readFailure.cwd);
    const result = await callTool(readFailure.definition, { path: "scene.excalidraw" }, ctx);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.kind, "output-read");
    assert.equal(existsSync(dirname(readFailure.adapter.calls[0].output)), false);
  });
});

describe("explicit exports", () => {
  it("authorizes and exports PNG while returning both image channels and keeping the file", async () => {
    const h = setup();
    const { ctx, confirmCalls } = makeCtx(h.cwd);
    const output = join(h.cwd, "out.png");
    const canonicalOutput = join(h.canonicalCwd, "out.png");
    const result = await callTool(
      h.definition,
      { path: "scene.excalidraw", output: "out.png", scale: 1.5, frame: "Flow" },
      ctx,
    );
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.path, h.scenePath);
    assert.equal(result.structuredContent.output, canonicalOutput);
    assert.equal(result.structuredContent.format, "png");
    assert.equal(result.structuredContent.managed, false);
    assertPngChannels(result, PNG_BYTES.toString("base64"));
    assert.match(result.content[0].text, /explicit export kept/);
    assertResultCommon(result);
    await assertMatchesOutputSchema(h.definition, result);

    assert.deepEqual(h.policy.calls, [
      { surface: "write", value: canonicalOutput },
      { surface: "path_write", value: canonicalOutput },
      { surface: "external_directory_write", value: canonicalOutput },
    ]);
    assert.equal(confirmCalls.length, 0);
    assert.deepEqual(h.queue.calls, [canonicalOutput]);
    assert.equal(h.adapter.calls.length, 1);
    assert.equal(h.adapter.calls[0].path, h.scenePath);
    assert.equal(h.adapter.calls[0].output, canonicalOutput);
    assert.deepEqual(h.adapter.calls[0].options, { cwd: h.cwd, scale: 1.5, frame: "Flow" });
    assert.equal(h.order.indexOf(`queue:start:${canonicalOutput}`) < h.order.indexOf(`queue:end:${canonicalOutput}`), true);
    assert.equal(existsSync(output), true);
    assert.deepEqual(readFileSync(output), PNG_BYTES);
  });

  it("exports SVG with metadata only and keeps the caller-owned file", async () => {
    const h = setup();
    const { ctx } = makeCtx(h.cwd);
    const output = join(h.cwd, "out.svg");
    const result = await callTool(h.definition, { path: "scene.excalidraw", output: "out.svg" }, ctx);
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.format, "svg");
    assert.equal(result.structuredContent.width, 320);
    assert.equal(result.structuredContent.height, 200);
    assert.equal(result.structuredContent.managed, false);
    assert.equal(result.structuredContent.image, undefined);
    assert.equal(result.content.length, 1);
    assert.match(result.content[0].text, /svg/);
    assert.match(result.content[0].text, /explicit export kept/);
    assertResultCommon(result);
    await assertMatchesOutputSchema(h.definition, result);
    assert.equal(existsSync(output), true);
    assert.deepEqual(readFileSync(output), SVG_BYTES);
    assert.equal(h.policy.calls.length, 3);
    assert.deepEqual(h.queue.calls, [join(h.canonicalCwd, "out.svg")]);
  });

  it("prompts once for ask policy and allows explicit export only after approval", async () => {
    const h = setup({
      policyStates: {
        path_write: { state: "ask", matchedPattern: "*" },
        external_directory_write: { state: "ask", matchedPattern: "/tmp/*" },
      },
    });
    const { ctx, confirmCalls } = makeCtx(h.cwd, { confirm: true });
    const result = await callTool(h.definition, { path: "scene.excalidraw", output: "asked.png" }, ctx);
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.ok, true);
    assert.equal(confirmCalls.length, 1);
    assert.match(confirmCalls[0].message, /path_write/);
    assert.equal(h.adapter.calls.length, 1);
    assert.equal(existsSync(join(h.cwd, "asked.png")), true);
  });

  it("refuses deny, missing service, unavailable UI, and declined asks before render or file creation", async () => {
    const cases: Array<{
      label: string;
      setup: ReturnType<typeof setup>;
      ctx: ExtensionToolContext;
      confirmCalls?: Array<{ title: string; message: string }>;
      kind: string;
    }> = [];

    {
      const h = setup({ policyStates: { path_write: { state: "deny", matchedPattern: "*.png" } } });
      const made = makeCtx(h.cwd, { confirm: true });
      cases.push({ label: "deny", setup: h, ctx: made.ctx, confirmCalls: made.confirmCalls, kind: "permission-denied" });
    }
    {
      const h = setup({ resolveService: () => undefined });
      const made = makeCtx(h.cwd, { confirm: true });
      cases.push({ label: "missing service", setup: h, ctx: made.ctx, confirmCalls: made.confirmCalls, kind: "permission-unavailable" });
    }
    {
      const h = setup({ policyStates: { write: { state: "ask", matchedPattern: "*" } } });
      const made = makeCtx(h.cwd, { hasUI: false, confirm: true });
      cases.push({ label: "no UI", setup: h, ctx: made.ctx, confirmCalls: made.confirmCalls, kind: "permission-ask-unavailable" });
    }
    {
      const h = setup({ policyStates: { external_directory_write: { state: "ask", matchedPattern: "/tmp/*" } } });
      const made = makeCtx(h.cwd, { confirm: false });
      cases.push({ label: "declined", setup: h, ctx: made.ctx, confirmCalls: made.confirmCalls, kind: "permission-denied" });
    }

    for (const testCase of cases) {
      const output = join(testCase.setup.cwd, `refused-${testCase.label.replace(/\s+/g, "-")}.png`);
      const result = await callTool(testCase.setup.definition, { path: "scene.excalidraw", output }, testCase.ctx);
      assert.equal(result.isError, true, testCase.label);
      assert.equal(result.structuredContent.ok, false, testCase.label);
      assert.equal(result.structuredContent.error.kind, testCase.kind, testCase.label);
      assert.equal(result.structuredContent.output, join(testCase.setup.canonicalCwd, `refused-${testCase.label.replace(/\s+/g, "-")}.png`));
      assert.equal(testCase.setup.adapter.calls.length, 0, testCase.label);
      assert.equal(testCase.setup.queue.calls.length, 0, testCase.label);
      assert.equal(existsSync(output), false, testCase.label);
      if (testCase.label === "no UI") assert.equal(testCase.confirmCalls?.length, 0);
      if (testCase.label === "declined") assert.equal(testCase.confirmCalls?.length, 1);
      assertResultCommon(result);
      await assertMatchesOutputSchema(testCase.setup.definition, result);
    }
  });

  it("leaves caller-owned files untouched when an explicit render fails or read fails", async () => {
    const h = setup({
      renderHandler: () => ({
        ok: false,
        error: { kind: "exit", message: `render failed ${SECRET_URL}` },
        stderr: `render stderr ${SECRET_URL}`,
      }),
    });
    const { ctx } = makeCtx(h.cwd);
    const output = join(h.cwd, "existing.png");
    writeFileSync(output, "existing caller data");
    const result = await callTool(h.definition, { path: "scene.excalidraw", output: "existing.png" }, ctx);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.kind, "exit");
    assert.match(result.structuredContent.error.message, /\[redacted excaly URL\]/);
    assert.match(result.structuredContent.stderr, /\[redacted excaly URL\]/);
    assert.match(result.content[0].text, /\[redacted excaly URL\]/);
    assert.equal(existsSync(output), true);
    assert.equal(readFileSync(output, "utf8"), "existing caller data");
    assertResultCommon(result);
    await assertMatchesOutputSchema(h.definition, result);

    const readFail = setup({
      renderHandler: () => ({
        ok: true,
        value: { path: "/missing/out.png", format: "png", width: 1, height: 1 },
        exitCode: 0,
        stderr: "",
      }),
    });
    const made = makeCtx(readFail.cwd);
    const ok = await callTool(readFail.definition, { path: "scene.excalidraw", output: "out.png" }, made.ctx);
    assert.equal(ok.isError, true);
    assert.equal(ok.structuredContent.error.kind, "output-read");
  });
});

describe("render input validation and headless behavior", () => {
  it("rejects conflicting crops and invalid options/path/output before policy or render", async () => {
    const h = setup();
    const { ctx } = makeCtx(h.cwd);
    const invalidCases: Array<Record<string, unknown>> = [
      {},
      { path: "" },
      { path: "bad\0scene.excalidraw" },
      { path: "scene.excalidraw", output: "out.png", frame: "Flow", elements: ["a"] },
      { path: "scene.excalidraw", output: "out.png", frame: "   " },
      { path: "scene.excalidraw", output: "out.png", elements: ["a", " "] },
      { path: "scene.excalidraw", output: "out.png", elements: [1] },
      { path: "scene.excalidraw", output: "out.png", scale: 0 },
      { path: "scene.excalidraw", output: "out.png", scale: Number.NaN },
      { path: "scene.excalidraw", output: "out.png", background: "checkerboard" },
      { path: "scene.excalidraw", output: "out.png", timeoutMs: 0 },
      { path: "scene.excalidraw", output: "out.png", timeoutMs: MAX_RENDER_TIMEOUT_MS + 1 },
      { path: "scene.excalidraw", output: "out.txt" },
      { path: "scene.excalidraw", output: "" },
      { path: "scene.excalidraw", output: "bad\0out.png" },
      { path: "scene.excalidraw", output: 42 },
    ];
    for (const params of invalidCases) {
      const result = await callTool(h.definition, params, ctx);
      assert.equal(result.isError, true, JSON.stringify(params));
      assert.equal(result.structuredContent.ok, false, JSON.stringify(params));
      assert.ok(["invocation", "path"].includes(result.structuredContent.error.kind), JSON.stringify(params));
      assertResultCommon(result);
      await assertMatchesOutputSchema(h.definition, result);
    }
    assert.equal(h.adapter.calls.length, 0);
    assert.equal(h.policy.calls.length, 0);
    assert.equal(h.queue.calls.length, 0);
  });

  it("allows authorized renders headlessly and refuses asks without UI", async () => {
    for (const mode of ["print", "json", "rpc"] as const) {
      const h = setup();
      const { ctx } = makeCtx(h.cwd, { mode, hasUI: false });
      const result = await callTool(h.definition, { path: "scene.excalidraw", output: `headless-${mode}.svg` }, ctx);
      assert.equal(result.isError, undefined, mode);
      assert.equal(result.structuredContent.ok, true, mode);
      assert.equal(result.structuredContent.format, "svg", mode);
      assertResultCommon(result);
    }

    const ask = setup({ policyStates: { write: { state: "ask", matchedPattern: "*" } } });
    const print = makeCtx(ask.cwd, { mode: "print", hasUI: false, confirm: true });
    const refused = await callTool(ask.definition, { path: "scene.excalidraw", output: "out.png" }, print.ctx);
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent.error.kind, "permission-ask-unavailable");
    assert.equal(print.confirmCalls.length, 0);
    assert.equal(ask.adapter.calls.length, 0);
  });
});
