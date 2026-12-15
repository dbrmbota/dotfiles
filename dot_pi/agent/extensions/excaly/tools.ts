import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { redactAuthenticatedUrls } from "./cli.ts";
import {
  WATCH_STATUS_NOTICE,
  type CloseSessionResult,
  type OpenSessionResult,
  type SessionCoordinator,
  type UnwatchResult,
  type WatchStatusResult,
} from "./session.ts";
import type { WatchStatus } from "./listener.ts";

export const SESSION_TOOL_NAMES = [
  "excaly_open",
  "excaly_watch_status",
  "excaly_unwatch",
  "excaly_close",
] as const;

export const EXCALY_NAMESPACE = {
  name: "excaly",
  description: "Excaly browser scene sessions and continuous review delivery",
} as const;

export interface SessionToolsDeps {
  coordinator: SessionCoordinator;
}

const EXCALY_PATH_INPUT = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Path to the .excalidraw scene, relative to the current working directory or absolute",
    },
  },
  required: ["path"],
} as const;

const EXCALY_STATUS_INPUT = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Optional .excalidraw scene path; omit to inspect all locally tracked watches",
    },
  },
} as const;

const WATCH_STATUS_SCHEMA = {
  type: "object",
  required: ["path", "state"],
  properties: {
    path: { type: "string" },
    state: { type: "string", enum: ["watching", "stopped", "failed"] },
    reason: { type: "string" },
    detail: { type: "string" },
  },
} as const;

const OPEN_SERVER_SCHEMA = {
  type: "object",
  required: ["ok", "outcome"],
  properties: {
    ok: { type: "boolean" },
    outcome: { type: "string", enum: ["ready", "failed", "skipped"] },
    message: { type: "string" },
  },
} as const;

const CLOSE_SERVER_SCHEMA = {
  type: "object",
  required: ["ok", "outcome"],
  properties: {
    ok: { type: "boolean" },
    outcome: { type: "string", enum: ["closed", "failed", "skipped"] },
    message: { type: "string" },
  },
} as const;

const OPEN_LISTENER_SCHEMA = {
  type: "object",
  required: ["ok", "outcome"],
  properties: {
    ok: { type: "boolean" },
    outcome: { type: "string", enum: ["started", "reused", "failed", "skipped"] },
    status: WATCH_STATUS_SCHEMA,
    error: { type: "string" },
  },
} as const;

const OPEN_OUTPUT_SCHEMA = {
  type: "object",
  required: ["ok", "path", "server", "listener", "cleanupTracked"],
  properties: {
    ok: { type: "boolean" },
    path: { type: "string" },
    server: OPEN_SERVER_SCHEMA,
    listener: OPEN_LISTENER_SCHEMA,
    cleanupTracked: { type: "boolean" },
    error: { type: "string" },
  },
} as const;

const WATCH_STATUS_OUTPUT_SCHEMA = {
  type: "object",
  required: ["ok", "scope", "watches", "cleanupPaths", "notice"],
  properties: {
    ok: { type: "boolean" },
    scope: { type: "string", enum: ["path", "all"] },
    path: { type: "string" },
    watches: { type: "array", items: WATCH_STATUS_SCHEMA },
    cleanupPaths: { type: "array", items: { type: "string" } },
    cleanupTracked: { type: "boolean" },
    notice: { type: "string" },
    error: { type: "string" },
  },
} as const;

const UNWATCH_OUTPUT_SCHEMA = {
  type: "object",
  required: ["ok", "path", "stopped", "discarded", "cleanupTracked"],
  properties: {
    ok: { type: "boolean" },
    path: { type: "string" },
    stopped: { type: "boolean" },
    status: WATCH_STATUS_SCHEMA,
    discarded: { type: "number" },
    cleanupTracked: { type: "boolean" },
    error: { type: "string" },
  },
} as const;

const CLOSE_OUTPUT_SCHEMA = {
  type: "object",
  required: ["ok", "path", "stoppedListener", "discarded", "server", "cleanupTracked"],
  properties: {
    ok: { type: "boolean" },
    path: { type: "string" },
    stoppedListener: { type: "boolean" },
    status: WATCH_STATUS_SCHEMA,
    discarded: { type: "number" },
    server: CLOSE_SERVER_SCHEMA,
    cleanupTracked: { type: "boolean" },
    error: { type: "string" },
  },
} as const;

function redactValue<T>(value: T): T {
  if (typeof value === "string") return redactAuthenticatedUrls(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item)) as T;
  if (value !== null && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) output[key] = redactValue(entry);
    }
    return output as T;
  }
  return value;
}

function toolResult(text: string, structured: unknown, isError: boolean) {
  const cleanStructured = redactValue(structured);
  return {
    content: [{ type: "text" as const, text: redactAuthenticatedUrls(text) }],
    details: cleanStructured,
    structuredContent: cleanStructured,
    ...(isError ? { isError: true as const } : {}),
  };
}

function requireTui(toolName: string, ctx: ExtensionToolContext): string | undefined {
  if (ctx.mode === "tui") return undefined;
  return `${toolName} requires TUI mode (current mode: ${ctx.mode}); no side effects were performed.`;
}

function tuiOpenError(toolName: string, rawPath: string, message: string): OpenSessionResult {
  return {
    ok: false,
    path: rawPath,
    server: { ok: false, outcome: "skipped", message },
    listener: { ok: false, outcome: "skipped", error: message },
    cleanupTracked: false,
    error: message,
  };
}

function tuiStatusError(rawPath: string | undefined, message: string): WatchStatusResult {
  return {
    ok: false,
    scope: rawPath === undefined ? "all" : "path",
    ...(rawPath !== undefined ? { path: rawPath } : {}),
    watches: [],
    cleanupPaths: [],
    notice: WATCH_STATUS_NOTICE,
    error: message,
  };
}

function tuiUnwatchError(rawPath: string, message: string): UnwatchResult {
  return {
    ok: false,
    path: rawPath,
    stopped: false,
    discarded: 0,
    cleanupTracked: false,
    error: message,
  };
}

function tuiCloseError(rawPath: string, message: string): CloseSessionResult {
  return {
    ok: false,
    path: rawPath,
    stoppedListener: false,
    discarded: 0,
    server: { ok: false, outcome: "skipped", message },
    cleanupTracked: false,
    error: message,
  };
}

function describeStatus(status: WatchStatus): string {
  if (status.state === "watching") return `${status.path} is watching`;
  const detail = status.detail === undefined ? "" : `: ${status.detail}`;
  return `${status.path} is ${status.state} (${status.reason})${detail}`;
}

function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function openContent(result: OpenSessionResult): string {
  if (!result.server.ok) {
    return `Failed to open ${result.path}: ${result.error ?? result.server.message ?? "unknown error"}.`;
  }
  const parts: string[] = [`Opened ${result.path}: server ready`];
  if (result.listener.ok && result.listener.status) {
    parts.push(`listener ${result.listener.outcome} (${result.listener.status.state})`);
  } else if (result.listener.outcome === "failed") {
    parts.push(`listener failed: ${result.listener.error ?? "unknown error"}`);
  } else {
    parts.push(`listener ${result.listener.outcome}${result.listener.error ? `: ${result.listener.error}` : ""}`);
  }
  if (result.server.message !== undefined) parts.push(`server warning: ${result.server.message}`);
  parts.push(result.cleanupTracked ? "cleanup tracked for shutdown" : "cleanup not tracked");
  if (!result.ok && result.listener.outcome === "failed") parts.push("reopen to resubscribe");
  return `${parts.join("; ")}.`;
}

function statusContent(result: WatchStatusResult): string {
  if (!result.ok) {
    return `Failed to query watch status: ${result.error ?? "unknown error"}.`;
  }
  if (result.scope === "all") {
    const watches = result.watches.length === 0 ? "no local watches" : result.watches.map(describeStatus).join("; ");
    const cleanup = result.cleanupPaths.length === 0 ? "no cleanup paths tracked" : `cleanup tracked: ${result.cleanupPaths.join(", ")}`;
    return `Local Excaly watches: ${watches}; ${cleanup}. ${result.notice}`;
  }
  const status = result.watches[0];
  const state = status === undefined ? `no local watch for ${result.path ?? "scene"}` : describeStatus(status);
  const cleanup = result.cleanupTracked ? "cleanup responsibility retained" : "cleanup not tracked";
  return `${state}; ${cleanup}. ${result.notice}`;
}

function unwatchContent(result: UnwatchResult): string {
  if (!result.ok) {
    return `Failed to unwatch ${result.path}: ${result.error ?? "unknown error"}.`;
  }
  const listener = result.stopped ? "listener stopped" : "no active local listener";
  const cleanup = result.cleanupTracked ? "cleanup responsibility retained" : "cleanup not tracked";
  return `Unwatched ${result.path}: ${listener}; discarded ${plural(result.discarded, "pending review")}; ${cleanup}.`;
}

function closeContent(result: CloseSessionResult): string {
  if (result.server.ok) {
    const listener = result.stoppedListener ? "listener stopped" : "no active local listener";
    const warning = result.server.message === undefined ? "" : ` Server warning: ${result.server.message}.`;
    const error = result.error === undefined ? "" : ` ${result.error}.`;
    return `Closed ${result.path}: server closed; ${listener}; discarded ${plural(result.discarded, "pending review")}; cleanup responsibility released.${warning}${error}`;
  }
  if (result.server.outcome === "skipped") {
    return `Close skipped for ${result.path}: ${result.error ?? result.server.message ?? "unknown error"}.`;
  }
  const listener = result.stoppedListener ? "listener stopped" : "no active local listener";
  const cleanup = result.cleanupTracked ? "cleanup responsibility retained for shutdown retry" : "cleanup not tracked";
  return `Close failed for ${result.path}: ${result.error ?? result.server.message ?? "unknown error"}; ${listener}; discarded ${plural(result.discarded, "pending review")}; ${cleanup}.`;
}

export function createSessionToolDefinitions(deps: SessionToolsDeps): ToolDefinition[] {
  const { coordinator } = deps;

  const openTool = {
    name: "excaly_open",
    label: "Open Excaly Scene",
    description:
      "Open, create or reuse a detached Excaly browser session for an .excalidraw scene, then start or reuse continuous review listening. Tracks the server for shutdown cleanup and reports server and listener outcomes separately. Requires TUI mode.",
    parameters: EXCALY_PATH_INPUT,
    outputSchema: OPEN_OUTPUT_SCHEMA,
    namespace: EXCALY_NAMESPACE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    executionMode: "sequential" as const,
    async execute(_toolCallId: string, params: { path?: string }, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) {
      const rawPath = params?.path ?? "";
      const message = requireTui("excaly_open", ctx);
      if (message !== undefined) {
        const result = tuiOpenError("excaly_open", rawPath, message);
        return toolResult(openContent(result), result, true);
      }
      const result = await coordinator.open(rawPath, {
        cwd: ctx.cwd,
        ...(signal !== undefined ? { signal } : {}),
      });
      const cleaned = redactValue(result);
      return toolResult(openContent(cleaned), cleaned, !cleaned.ok);
    },
  };

  const watchStatusTool = {
    name: "excaly_watch_status",
    label: "Excaly Watch Status",
    description:
      "Report local Excaly review-listener state for one scene or all tracked watches, including stopped and failed states and cleanup tracking. Local state is not proof of server-side review registration. Requires TUI mode.",
    parameters: EXCALY_STATUS_INPUT,
    outputSchema: WATCH_STATUS_OUTPUT_SCHEMA,
    namespace: EXCALY_NAMESPACE,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    executionMode: "sequential" as const,
    async execute(_toolCallId: string, params: { path?: string }, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) {
      const message = requireTui("excaly_watch_status", ctx);
      if (message !== undefined) {
        const result = tuiStatusError(params?.path, message);
        return toolResult(statusContent(result), result, true);
      }
      const result = coordinator.watchStatus(params?.path, { cwd: ctx.cwd });
      const cleaned = redactValue(result);
      return toolResult(statusContent(cleaned), cleaned, !cleaned.ok);
    },
  };

  const unwatchTool = {
    name: "excaly_unwatch",
    label: "Unwatch Excaly Scene",
    description:
      "Stop the local Excaly review listener for a scene and discard pending review feedback for that file while retaining shutdown cleanup responsibility. Requires TUI mode.",
    parameters: EXCALY_PATH_INPUT,
    outputSchema: UNWATCH_OUTPUT_SCHEMA,
    namespace: EXCALY_NAMESPACE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    executionMode: "sequential" as const,
    async execute(_toolCallId: string, params: { path?: string }, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) {
      const rawPath = params?.path ?? "";
      const message = requireTui("excaly_unwatch", ctx);
      if (message !== undefined) {
        const result = tuiUnwatchError(rawPath, message);
        return toolResult(unwatchContent(result), result, true);
      }
      const result = await coordinator.unwatch(rawPath, { cwd: ctx.cwd });
      const cleaned = redactValue(result);
      return toolResult(unwatchContent(cleaned), cleaned, !cleaned.ok);
    },
  };

  const closeTool = {
    name: "excaly_close",
    label: "Close Excaly Scene",
    description:
      "Stop the local Excaly review listener, discard pending feedback for a scene, and close its Excaly server by file. Releases cleanup responsibility on success and retains it on failure for shutdown retry. Requires TUI mode.",
    parameters: EXCALY_PATH_INPUT,
    outputSchema: CLOSE_OUTPUT_SCHEMA,
    namespace: EXCALY_NAMESPACE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    executionMode: "sequential" as const,
    async execute(_toolCallId: string, params: { path?: string }, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) {
      const rawPath = params?.path ?? "";
      const message = requireTui("excaly_close", ctx);
      if (message !== undefined) {
        const result = tuiCloseError(rawPath, message);
        return toolResult(closeContent(result), result, true);
      }
      const result = await coordinator.close(rawPath, {
        cwd: ctx.cwd,
        ...(signal !== undefined ? { signal } : {}),
      });
      const cleaned = redactValue(result);
      return toolResult(closeContent(cleaned), cleaned, !cleaned.ok);
    },
  };

  return [openTool, watchStatusTool, unwatchTool, closeTool] as unknown as ToolDefinition[];
}

export function registerSessionTools(pi: ExtensionAPI, deps: SessionToolsDeps): void {
  for (const definition of createSessionToolDefinitions(deps)) {
    pi.registerTool(definition);
  }
}
