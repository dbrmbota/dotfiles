import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import {
  buildInspectArgs,
  buildNotesListArgs,
  buildRenderArgs,
  buildReviewWaitArgs,
  buildVerifyArgs,
  createExcalyAdapter,
  redactAuthenticatedUrls,
  type CliResult,
  type ExcalyAdapterOptions,
} from "./cli.ts";
import type { ProcessOutcome, ProcessRunner } from "./process.ts";
import type { OutputValidator } from "./schema.ts";

async function fixture<T = unknown>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(`./fixtures/valid/${name}.json`, import.meta.url), "utf8")) as T;
}

interface RecordedCall {
  command: string;
  args: string[];
  options: Parameters<ProcessRunner>[2];
}

function ok(stdout: string, extra: Partial<Extract<ProcessOutcome, { ok: true }>> = {}): ProcessOutcome {
  return {
    ok: true,
    code: 0,
    stdout,
    stderr: "",
    killed: false,
    truncated: false,
    timedOut: false,
    cancelled: false,
    ...extra,
  };
}

function failed(kind: "unavailable" | "cancelled" | "timeout", message: string): ProcessOutcome {
  return {
    ok: false,
    code: null,
    error: { kind, message },
    stdout: "",
    stderr: "",
    killed: kind !== "unavailable",
    truncated: false,
    timedOut: kind === "timeout",
    cancelled: kind === "cancelled",
  };
}

function fakeRunner(handler: (call: RecordedCall) => ProcessOutcome | Promise<ProcessOutcome>): {
  runner: ProcessRunner;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const runner: ProcessRunner = async (command, args, options) => {
    const call = { command, args: [...args], options };
    calls.push(call);
    return handler(call);
  };
  return { runner, calls };
}

function adapterWith(handler: (call: RecordedCall) => ProcessOutcome | Promise<ProcessOutcome>) {
  const fake = fakeRunner(handler);
  const adapter = createExcalyAdapter({ runner: fake.runner });
  return { adapter, calls: fake.calls };
}

function assertSuccess<T>(result: CliResult<T>): Extract<CliResult<T>, { ok: true }> {
  assert.equal(result.ok, true, result.ok ? "" : result.error.message);
  return result as Extract<CliResult<T>, { ok: true }>;
}

describe("argument builders", () => {
  it("places flags before -- and the scene path", () => {
    assert.deepEqual(buildVerifyArgs("/tmp/a.excalidraw"), ["verify", "--json", "--", "/tmp/a.excalidraw"]);
    assert.deepEqual(buildInspectArgs("--weird.excalidraw", { selected: true, frame: "Flow" }), [
      "inspect",
      "--json",
      "--selected",
      "--frame",
      "Flow",
      "--",
      "--weird.excalidraw",
    ]);
    assert.deepEqual(buildNotesListArgs("/tmp/a.excalidraw"), [
      "notes",
      "list",
      "--json",
      "--",
      "/tmp/a.excalidraw",
    ]);
    assert.deepEqual(buildReviewWaitArgs("/tmp/a.excalidraw", 86_400_000), [
      "review",
      "wait",
      "--json",
      "--timeout",
      "86400000ms",
      "--",
      "/tmp/a.excalidraw",
    ]);
    assert.deepEqual(
      buildRenderArgs("/tmp/a.excalidraw", "/tmp/out.png", {
        elements: ["a", "b"],
        scale: 2,
        background: "transparent",
        cliTimeoutMs: 2500,
      }),
      [
        "render",
        "--json",
        "-o",
        "/tmp/out.png",
        "--elements",
        "a",
        "--elements",
        "b",
        "--scale",
        "2",
        "--background",
        "transparent",
        "--timeout",
        "2500ms",
        "--",
        "/tmp/a.excalidraw",
      ],
    );
  });
});

describe("redactAuthenticatedUrls", () => {
  it("removes URLs with token query or credentials", () => {
    assert.equal(
      redactAuthenticatedUrls("failed http://127.0.0.1:5555/?token=secret-123 and done"),
      "failed [redacted excaly URL] and done",
    );
    assert.equal(
      redactAuthenticatedUrls("http://user:pass@127.0.0.1:5555/"),
      "[redacted excaly URL]",
    );
    assert.equal(redactAuthenticatedUrls("see https://example.com/docs"), "see https://example.com/docs");
  });
});

describe("createExcalyAdapter", () => {
  it("verifies a file path and preserves exit 0 and exit 1 diagnostics", async () => {
    const clean = await fixture("verify");
    const findings = await fixture("verify-findings");
    const { adapter, calls } = adapterWith(({ args }) =>
      args.at(-1) === "/tmp/findings.excalidraw"
        ? ok(JSON.stringify(findings), { code: 1 })
        : ok(JSON.stringify(clean)),
    );
    const cleanResult = assertSuccess(await adapter.verifyFile("/tmp/clean.excalidraw", { cwd: "/tmp" }));
    assert.equal(cleanResult.exitCode, 0);
    assert.deepEqual(cleanResult.value.diagnostics, []);
    assert.equal(calls[0].command, "excaly");
    assert.deepEqual(calls[0].args, ["verify", "--json", "--", "/tmp/clean.excalidraw"]);
    assert.equal(calls[0].options.cwd, "/tmp");
    assert.equal(calls[0].options.timeoutMs, 30_000);

    const findingResult = assertSuccess(await adapter.verifyFile("/tmp/findings.excalidraw", { cwd: "/tmp" }));
    assert.equal(findingResult.exitCode, 1);
    assert.equal(findingResult.value.diagnostics[0].rule, "duplicate-id");
  });

  it("verifies complete JSON through stdin", async () => {
    const value = await fixture("verify-findings");
    const scene = '{"type":"excalidraw","elements":[]}';
    const { adapter, calls } = adapterWith(() => ok(JSON.stringify(value), { code: 1 }));
    const result = assertSuccess(await adapter.verifyStdin(scene, { cwd: "/tmp" }));
    assert.equal(result.exitCode, 1);
    assert.deepEqual(calls[0].args, ["verify", "--json", "--", "-"]);
    assert.equal(calls[0].options.stdin, scene);
  });

  it("maps verify exit 2 to an invocation error without raw stdout", async () => {
    const { adapter } = adapterWith(() => ok("partial", { code: 2, stderr: "cannot read file" }));
    const result = await adapter.verifyFile("/tmp/a.excalidraw", { cwd: "/tmp" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.kind, "invocation");
    assert.equal(result.error.exitCode, 2);
    assert.equal(result.error.message, "cannot read file");
    assert.equal(result.stderr, "cannot read file");
  });

  it("rejects malformed JSON without echoing it", async () => {
    const { adapter } = adapterWith(() => ok("not json secret-body"));
    const result = await adapter.inspect("/tmp/a.excalidraw", { cwd: "/tmp" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.kind, "malformed");
    assert.match(result.error.message, /malformed JSON/);
    assert.ok(!result.error.message.includes("secret-body"));
  });

  it("maps schema mismatches to schema errors", async () => {
    const { adapter } = adapterWith(() => ok("{}"));
    const result = await adapter.notesList("/tmp/a.excalidraw", { cwd: "/tmp" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.kind, "schema");
    assert.match(result.error.message, /notes-list output failed schema validation/);
  });

  it("reports validator unavailability separately", async () => {
    const validator: OutputValidator = async () => ({
      ok: false,
      kind: "validator-unavailable",
      error: "schema validator unavailable: ajv missing",
    });
    const fake = fakeRunner(() => ok(JSON.stringify({})));
    const adapter = createExcalyAdapter({ runner: fake.runner, validator });
    const result = await adapter.verifyFile("/tmp/a.excalidraw", { cwd: "/tmp" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.kind, "validator-unavailable");
  });

  it("passes inspect selection, frame, notice and notesError through", async () => {
    const inspect = await fixture("inspect");
    const notesError = await fixture("inspect-notes-error");
    const { adapter, calls } = adapterWith(({ args }) =>
      args.includes("--selected") ? ok(JSON.stringify(inspect)) : ok(JSON.stringify(notesError)),
    );
    const selected = assertSuccess(
      await adapter.inspect("/tmp/a.excalidraw", { cwd: "/tmp", selected: true, frame: "Flow" }),
    );
    assert.deepEqual(calls[0].args, [
      "inspect",
      "--json",
      "--selected",
      "--frame",
      "Flow",
      "--",
      "/tmp/a.excalidraw",
    ]);
    assert.match(selected.value.notice, /untrusted/);
    assert.equal(selected.value.notes?.length, 1);

    const noNotes = assertSuccess(await adapter.inspect("/tmp/a.excalidraw", { cwd: "/tmp" }));
    assert.equal(noNotes.value.notesError, "notes unavailable");

    const blank = await adapter.inspect("/tmp/a.excalidraw", { cwd: "/tmp", frame: "  " });
    assert.equal(blank.ok, false);
    if (blank.ok) return;
    assert.equal(blank.error.kind, "invocation");
    assert.equal(calls.length, 2);
  });

  it("builds render flags, adds startup grace and preserves warnings", async () => {
    const render = await fixture("render");
    const { adapter, calls } = adapterWith(() => ok(JSON.stringify(render), { stderr: "Warning: headless fallback\n" }));
    const result = assertSuccess(
      await adapter.render("/tmp/a.excalidraw", "/tmp/out.png", {
        cwd: "/tmp",
        frame: "Flow",
        scale: 2,
        background: "transparent",
        cliTimeoutMs: 2500,
      }),
    );
    assert.deepEqual(calls[0].args, [
      "render",
      "--json",
      "-o",
      "/tmp/out.png",
      "--frame",
      "Flow",
      "--scale",
      "2",
      "--background",
      "transparent",
      "--timeout",
      "2500ms",
      "--",
      "/tmp/a.excalidraw",
    ]);
    assert.equal(calls[0].options.timeoutMs, 7500);
    assert.equal(result.stderr, "Warning: headless fallback");
    assert.equal(result.value.format, "png");
  });

  it("rejects conflicting crops and invalid render options before running", async () => {
    const { adapter, calls } = adapterWith(() => ok("{}"));
    const cases = [
      () => adapter.render("/tmp/a.excalidraw", "/tmp/o.png", { cwd: "/tmp", frame: "F", elements: ["a"] }),
      () => adapter.render("/tmp/a.excalidraw", "/tmp/o.png", { cwd: "/tmp", scale: 0 }),
      () => adapter.render("/tmp/a.excalidraw", "/tmp/o.png", { cwd: "/tmp", cliTimeoutMs: 300_001 }),
      () =>
        adapter.render("/tmp/a.excalidraw", "/tmp/o.png", {
          cwd: "/tmp",
          background: "white" as "scene",
        }),
    ];
    for (const call of cases) {
      const result = await call();
      assert.equal(result.ok, false);
      if (result.ok) continue;
      assert.equal(result.error.kind, "invocation");
    }
    assert.equal(calls.length, 0);
  });

  it("maps render failure to an exit error with sanitized stderr", async () => {
    const { adapter } = adapterWith(() =>
      ok("", { code: 1, stderr: "render failed at http://127.0.0.1:9999/?token=secret\n" }),
    );
    const result = await adapter.render("/tmp/a.excalidraw", "/tmp/o.png", { cwd: "/tmp" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.kind, "exit");
    assert.equal(result.error.exitCode, 1);
    assert.equal(result.error.message, "render failed at [redacted excaly URL]");
    assert.equal(result.stderr, "render failed at [redacted excaly URL]");
  });

  it("lists notes with the default notice and entries", async () => {
    const notes = await fixture("notes-list");
    const { adapter, calls } = adapterWith(() => ok(JSON.stringify(notes)));
    const result = assertSuccess(await adapter.notesList("/tmp/a.excalidraw", { cwd: "/tmp" }));
    assert.deepEqual(calls[0].args, ["notes", "list", "--json", "--", "/tmp/a.excalidraw"]);
    assert.match(result.value.notice, /untrusted/);
    assert.equal(result.value.notes.length, 1);
  });

  it("returns review-wait verdict, timeout and error outcomes", async () => {
    const verdict = await fixture("review-wait");
    const responses: ProcessOutcome[] = [
      ok(JSON.stringify(verdict)),
      ok("", { code: 1, stderr: "review wait timed out\n" }),
      ok("", { code: 2, stderr: "no active session\n" }),
    ];
    const { adapter, calls } = adapterWith(() => responses.shift()!);
    const success = await adapter.reviewWait("/tmp/a.excalidraw", { cwd: "/tmp", waitTimeoutMs: 86_400_000 });
    assert.equal(success.kind, "verdict");
    if (success.kind !== "verdict") return;
    assert.equal(success.value.verdict, "changes_requested");
    assert.deepEqual(calls[0].args, [
      "review",
      "wait",
      "--json",
      "--timeout",
      "86400000ms",
      "--",
      "/tmp/a.excalidraw",
    ]);
    assert.equal(calls[0].options.timeoutMs, 86_405_000);

    const timeout = await adapter.reviewWait("/tmp/a.excalidraw", { cwd: "/tmp" });
    assert.equal(timeout.kind, "timeout");
    if (timeout.kind !== "timeout") return;
    assert.equal(timeout.message, "review wait timed out");
    assert.equal(calls[1].options.timeoutMs, 30 * 60_000 + 5000);

    const failure = await adapter.reviewWait("/tmp/a.excalidraw", { cwd: "/tmp" });
    assert.equal(failure.kind, "error");
    if (failure.kind !== "error") return;
    assert.equal(failure.error.kind, "invocation");
    assert.equal(failure.error.message, "no active session");
  });

  it("validates review wait timeout bounds before running", async () => {
    const { adapter, calls } = adapterWith(() => ok("{}"));
    for (const waitTimeoutMs of [0, 1.5, 86_400_001]) {
      const result = await adapter.reviewWait("/tmp/a.excalidraw", { cwd: "/tmp", waitTimeoutMs });
      assert.equal(result.kind, "error");
      if (result.kind !== "error") continue;
      assert.equal(result.error.kind, "invocation");
    }
    assert.equal(calls.length, 0);
  });

  it("propagates process unavailable, timeout and cancellation errors", async () => {
    for (const kind of ["unavailable", "timeout", "cancelled"] as const) {
      const { adapter } = adapterWith(() => failed(kind, `${kind} from runner`));
      const result = await adapter.inspect("/tmp/a.excalidraw", { cwd: "/tmp" });
      assert.equal(result.ok, false);
      if (result.ok) continue;
      assert.equal(result.error.kind, kind);
      assert.match(result.error.message, new RegExp(kind));
    }
  });

  it("exposes raw run for open and close wiring", async () => {
    const { adapter, calls } = adapterWith(() => ok("http://127.0.0.1:1234/?token=secret\n"));
    const outcome = await adapter.run(["close", "--", "/tmp/a.excalidraw"], { cwd: "/tmp", timeoutMs: 5000 });
    assert.equal(outcome.ok, true);
    assert.deepEqual(calls[0].args, ["close", "--", "/tmp/a.excalidraw"]);
    assert.equal(calls[0].options.timeoutMs, 5000);
  });
});
