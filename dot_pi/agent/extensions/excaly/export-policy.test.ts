import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  authorizeExportDestination,
  EXPORT_POLICY_SURFACES,
  PERMISSION_SERVICES_KEY,
  resolvePermissionServiceFromGlobal,
  type PermissionCheckResultLike,
  type PermissionServiceLike,
} from "./export-policy.ts";

const OUTPUT = "/tmp/exports/scene.png";

function makeService(
  states: Record<string, PermissionCheckResultLike | (() => PermissionCheckResultLike)>,
) {
  const calls: Array<{ surface: string; value?: string; agentName?: string }> = [];
  const service: PermissionServiceLike = {
    checkPermission(surface, value, agentName) {
      calls.push({ surface, ...(value !== undefined ? { value } : {}), ...(agentName !== undefined ? { agentName } : {}) });
      const configured = states[surface] ?? { state: "allow" };
      return typeof configured === "function" ? configured() : configured;
    },
  };
  return { service, calls };
}

function resolverFor(service: PermissionServiceLike | undefined) {
  const calls: string[] = [];
  return {
    calls,
    resolveService: (sessionId: string) => {
      calls.push(sessionId);
      return service;
    },
  };
}

describe("authorizeExportDestination", () => {
  it("checks write, path_write and external_directory_write and allows without prompting", async () => {
    const fake = makeService({});
    let confirmCalls = 0;
    const result = await authorizeExportDestination({
      outputPath: OUTPUT,
      sessionId: "session-1",
      resolveService: resolverFor(fake.service).resolveService,
      hasUI: true,
      confirm: () => {
        confirmCalls += 1;
        return true;
      },
    });
    assert.equal(result.allowed, true);
    assert.equal(result.error, undefined);
    assert.equal(confirmCalls, 0);
    assert.deepEqual(fake.calls.map((call) => call.surface), [...EXPORT_POLICY_SURFACES]);
    assert.deepEqual(fake.calls.map((call) => call.value), [OUTPUT, OUTPUT, OUTPUT]);
    assert.deepEqual(result.checks, [
      { surface: "write", state: "allow" },
      { surface: "path_write", state: "allow" },
      { surface: "external_directory_write", state: "allow" },
    ]);
  });

  it("honors a deny over ask without prompting", async () => {
    const fake = makeService({
      write: { state: "allow" },
      path_write: { state: "deny", matchedPattern: "*.secret" },
      external_directory_write: { state: "ask", matchedPattern: "/tmp/*" },
    });
    let confirmCalls = 0;
    const result = await authorizeExportDestination({
      outputPath: "/tmp/exports/design.secret",
      sessionId: "session-1",
      resolveService: resolverFor(fake.service).resolveService,
      hasUI: true,
      confirm: () => {
        confirmCalls += 1;
        return true;
      },
    });
    assert.equal(result.allowed, false);
    assert.equal(result.error?.kind, "permission-denied");
    assert.match(result.error?.message ?? "", /path_write \(pattern "\*\.secret"\)/);
    assert.equal(confirmCalls, 0);
    assert.equal(fake.calls.length, 3);
    assert.equal(result.checks.length, 3);
  });

  it("prompts once for asks and proceeds only on explicit true", async () => {
    const fake = makeService({
      write: { state: "allow" },
      path_write: { state: "ask", matchedPattern: "*" },
      external_directory_write: { state: "ask", matchedPattern: "/tmp/*" },
    });
    const confirmations: Array<{ title: string; message: string }> = [];
    const allowed = await authorizeExportDestination({
      outputPath: OUTPUT,
      sessionId: "session-1",
      resolveService: resolverFor(fake.service).resolveService,
      hasUI: true,
      confirm: (title, message) => {
        confirmations.push({ title, message });
        return true;
      },
    });
    assert.equal(allowed.allowed, true);
    assert.equal(confirmations.length, 1);
    assert.equal(confirmations[0].title, "Allow Excaly export?");
    assert.ok(confirmations[0].message.includes(OUTPUT));
    assert.match(confirmations[0].message, /path_write \(pattern "\*"\)/);
    assert.match(confirmations[0].message, /external_directory_write \(pattern "\/tmp\/\*"\)/);
  });

  it("refuses asks when no UI or confirmation callback is available", async () => {
    const fake = makeService({ path_write: { state: "ask", matchedPattern: "*" } });
    const noUi = await authorizeExportDestination({
      outputPath: OUTPUT,
      sessionId: "session-1",
      resolveService: resolverFor(fake.service).resolveService,
      hasUI: false,
      confirm: () => true,
    });
    assert.equal(noUi.allowed, false);
    assert.equal(noUi.error?.kind, "permission-ask-unavailable");
    assert.match(noUi.error?.message ?? "", /requires user confirmation/);

    const noCallback = await authorizeExportDestination({
      outputPath: OUTPUT,
      sessionId: "session-1",
      resolveService: resolverFor(fake.service).resolveService,
      hasUI: true,
    });
    assert.equal(noCallback.allowed, false);
    assert.equal(noCallback.error?.kind, "permission-ask-unavailable");
  });

  it("refuses when the user declines or the confirmation dialog throws", async () => {
    const fake = makeService({ external_directory_write: { state: "ask", matchedPattern: "/tmp/*" } });
    for (const answer of [false, undefined]) {
      const declined = await authorizeExportDestination({
        outputPath: OUTPUT,
        sessionId: "session-1",
        resolveService: resolverFor(fake.service).resolveService,
        hasUI: true,
        confirm: async () => answer as unknown as boolean,
      });
      assert.equal(declined.allowed, false);
      assert.equal(declined.error?.kind, "permission-denied");
      assert.match(declined.error?.message ?? "", /not confirmed by the user/);
    }

    const failedDialog = await authorizeExportDestination({
      outputPath: OUTPUT,
      sessionId: "session-1",
      resolveService: resolverFor(fake.service).resolveService,
      hasUI: true,
      confirm: async () => {
        throw new Error("dialog failed");
      },
    });
    assert.equal(failedDialog.allowed, false);
    assert.equal(failedDialog.error?.kind, "permission-ask-unavailable");
    assert.match(failedDialog.error?.message ?? "", /confirmation dialog failed/);
  });

  it("refuses when session id, service lookup or checks fail or return invalid results", async () => {
    const noSession = await authorizeExportDestination({
      outputPath: OUTPUT,
      resolveService: () => makeService({}).service,
    });
    assert.equal(noSession.allowed, false);
    assert.equal(noSession.error?.kind, "permission-unavailable");
    assert.match(noSession.error?.message ?? "", /no session id/);

    const noService = await authorizeExportDestination({
      outputPath: OUTPUT,
      sessionId: "session-1",
      resolveService: () => undefined,
    });
    assert.equal(noService.allowed, false);
    assert.equal(noService.error?.kind, "permission-unavailable");
    assert.match(noService.error?.message ?? "", /permission policy service is unavailable/);

    const throwingLookup = await authorizeExportDestination({
      outputPath: OUTPUT,
      sessionId: "session-1",
      resolveService: () => {
        throw new Error("lookup failed");
      },
    });
    assert.equal(throwingLookup.allowed, false);
    assert.equal(throwingLookup.error?.kind, "permission-unavailable");

    const throwingCheck = makeService({
      path_write: () => {
        throw new Error("check failed");
      },
    });
    const failedCheck = await authorizeExportDestination({
      outputPath: OUTPUT,
      sessionId: "session-1",
      resolveService: () => throwingCheck.service,
    });
    assert.equal(failedCheck.allowed, false);
    assert.equal(failedCheck.error?.kind, "permission-unavailable");
    assert.match(failedCheck.error?.message ?? "", /permission check for path_write failed/);

    const invalidCheck = makeService({ write: { state: "maybe" } });
    const invalid = await authorizeExportDestination({
      outputPath: OUTPUT,
      sessionId: "session-1",
      resolveService: () => invalidCheck.service,
    });
    assert.equal(invalid.allowed, false);
    assert.equal(invalid.error?.kind, "permission-unavailable");
    assert.match(invalid.error?.message ?? "", /invalid result/);
  });

  it("redacts authenticated URLs from policy errors", async () => {
    const secretPath = "http://127.0.0.1:4321/?token=secret-policy-token";
    const fake = makeService({ write: { state: "deny", matchedPattern: "*" } });
    const result = await authorizeExportDestination({
      outputPath: secretPath,
      sessionId: "session-1",
      resolveService: () => fake.service,
    });
    assert.equal(result.allowed, false);
    assert.ok(!JSON.stringify(result).includes("secret-policy-token"));
    assert.match(result.error?.message ?? "", /\[redacted excaly URL\]/);
    assert.equal(fake.calls[0].value, secretPath);
  });
});

describe("resolvePermissionServiceFromGlobal", () => {
  it("reads the session-keyed global map defensively", () => {
    const previous = Reflect.get(globalThis, PERMISSION_SERVICES_KEY);
    try {
      const service = makeService({}).service;
      const map = new Map<string, unknown>();
      map.set("session-1", service);
      map.set("bad", { checkPermission: "not-a-function" });
      Reflect.set(globalThis, PERMISSION_SERVICES_KEY, map);
      assert.equal(resolvePermissionServiceFromGlobal("session-1"), service);
      assert.equal(resolvePermissionServiceFromGlobal("bad"), undefined);
      assert.equal(resolvePermissionServiceFromGlobal("missing"), undefined);
      assert.equal(resolvePermissionServiceFromGlobal(""), undefined);
      Reflect.set(globalThis, PERMISSION_SERVICES_KEY, new Map());
      assert.equal(resolvePermissionServiceFromGlobal("session-1"), undefined);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(globalThis, PERMISSION_SERVICES_KEY);
      else Reflect.set(globalThis, PERMISSION_SERVICES_KEY, previous);
    }
  });
});
