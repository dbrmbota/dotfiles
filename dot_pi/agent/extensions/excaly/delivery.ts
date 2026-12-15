import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createReviewListener,
  type ReviewListener,
  type ReviewListenerOptions,
  type WatchVerdict,
} from "./listener.ts";
import type { ReviewWaitCallResult } from "./cli.ts";

export const REVIEW_MESSAGE_TYPE = "excaly-review";

export interface ReviewMessageDetails {
  path: string;
  notice: string;
  file: string;
  verdict: "approved" | "approved_with_notes" | "changes_requested";
  globalNote: string;
  revision: number;
  notes: WatchVerdict["value"]["notes"];
  elements: WatchVerdict["value"]["elements"];
  unresolvedIds: string[];
  contextError?: string;
  stderr?: string;
}

export interface ReviewCustomMessage {
  customType: string;
  content: string;
  display: boolean;
  details: ReviewMessageDetails;
}

export interface ReviewSendOptions {
  triggerTurn: true;
  deliverAs: "followUp";
}

export interface ReviewDeliveryOptions {
  sendMessage: (message: ReviewCustomMessage, options: ReviewSendOptions) => void;
  warn?: (message: string) => void;
}

export interface DeliveryContext {
  isIdle(): boolean;
}

export interface ReviewDelivery {
  enqueue(verdict: WatchVerdict): boolean;
  recheck(ctx: DeliveryContext | undefined): boolean;
  beginPrompt(): void;
  endPrompt(ctx: DeliveryContext | undefined): boolean;
  invalidate(reason: string): number;
  invalidatePath(canonicalPath: string, reason?: string): number;
  dispose(): number;
  pendingCount(): number;
  isDisposed(): boolean;
}

export interface RegisterReviewDeliveryOptions {
  reviewWait: ReviewListenerOptions["reviewWait"];
  roundTimeoutMs?: number;
  warn?: (message: string) => void;
}

export interface ReviewDeliveryRuntime {
  listener: ReviewListener;
  delivery: ReviewDelivery;
  dispose(): number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function quotedList(values: readonly string[]): string {
  return values.length === 0 ? "[]" : `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

export function formatReviewMessage(verdict: WatchVerdict): ReviewCustomMessage {
  const { value } = verdict;
  const lines: string[] = [
    value.notice,
    "",
    `Excaly review verdict: ${value.verdict}`,
    `File: ${JSON.stringify(value.file)}`,
  ];
  if (value.file !== verdict.path) {
    lines.push(`Path: ${JSON.stringify(verdict.path)}`);
  }
  lines.push(
    `Revision: ${value.revision}`,
    `Global note: ${value.globalNote === "" ? "(none)" : JSON.stringify(value.globalNote)}`,
  );
  if (value.contextError !== undefined) {
    lines.push(`Context error: ${JSON.stringify(value.contextError)}`);
  }
  const stderr = verdict.stderr.trim();
  if (stderr !== "") {
    lines.push(`CLI warning: ${JSON.stringify(stderr)}`);
  }
  lines.push("", `Notes (${value.notes.length}):`);
  if (value.notes.length === 0) {
    lines.push("(none)");
  }
  for (const note of value.notes) {
    lines.push(
      `- ${JSON.stringify(note.id)} targets=${quotedList(note.elementIds)} createdAt=${JSON.stringify(note.createdAt)} body=${JSON.stringify(note.body)}`,
    );
  }
  lines.push("", `Elements (${value.elements.length}):`);
  if (value.elements.length === 0) {
    lines.push("(none)");
  }
  for (const element of value.elements) {
    const extras: string[] = [];
    if (element.label !== undefined) extras.push(`label=${JSON.stringify(element.label)}`);
    if (element.containerId !== undefined) extras.push(`containerId=${JSON.stringify(element.containerId)}`);
    lines.push(
      `- ${JSON.stringify(element.id)} type=${JSON.stringify(element.type)}${extras.length > 0 ? ` ${extras.join(" ")}` : ""}`,
    );
  }
  if (value.unresolvedIds.length > 0) {
    lines.push(`Unresolved IDs: ${quotedList(value.unresolvedIds)}`);
  }
  const details: ReviewMessageDetails = {
    ...value,
    path: verdict.path,
    ...(stderr !== "" ? { stderr } : {}),
  };
  return {
    customType: REVIEW_MESSAGE_TYPE,
    content: lines.join("\n"),
    display: true,
    details,
  };
}

export function createReviewDelivery(options: ReviewDeliveryOptions): ReviewDelivery {
  const queue: WatchVerdict[] = [];
  let promptDepth = 0;
  let disposed = false;
  let dispatching = false;

  const warn = (message: string): void => {
    try {
      (options.warn ?? ((text: string) => console.warn(text)))(message);
    } catch {
      // A warning sink must never break delivery.
    }
  };

  function recheck(ctx: DeliveryContext | undefined): boolean {
    if (disposed || dispatching || promptDepth > 0 || queue.length === 0) return false;
    if (ctx === undefined || !ctx.isIdle()) return false;
    const next = queue[0];
    if (next === undefined) return false;
    dispatching = true;
    try {
      const message = formatReviewMessage(next);
      options.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
      queue.shift();
      return true;
    } catch (error) {
      warn(`excaly: failed to deliver review: ${errorMessage(error)}`);
      return false;
    } finally {
      dispatching = false;
    }
  }

  return {
    enqueue(verdict) {
      if (disposed) return false;
      queue.push(verdict);
      return true;
    },

    recheck,

    beginPrompt() {
      promptDepth += 1;
    },

    endPrompt(ctx) {
      if (promptDepth > 0) promptDepth -= 1;
      if (promptDepth > 0) return false;
      return recheck(ctx);
    },

    invalidate(_reason) {
      const cleared = queue.length;
      queue.length = 0;
      return cleared;
    },

    invalidatePath(canonicalPath, _reason) {
      let kept = 0;
      let cleared = 0;
      for (const verdict of queue) {
        if (verdict.path === canonicalPath) {
          cleared += 1;
        } else {
          queue[kept] = verdict;
          kept += 1;
        }
      }
      queue.length = kept;
      return cleared;
    },

    dispose() {
      const cleared = queue.length;
      queue.length = 0;
      disposed = true;
      return cleared;
    },

    pendingCount() {
      return queue.length;
    },

    isDisposed() {
      return disposed;
    },
  };
}

function agentNameFrom(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const name = (data as { name?: unknown }).name;
  return typeof name === "string" && name.trim() !== "" ? name : undefined;
}

export function registerReviewDelivery(
  pi: ExtensionAPI,
  options: RegisterReviewDeliveryOptions,
): ReviewDeliveryRuntime {
  let lastCtx: ExtensionContext | undefined;
  let currentAgentName: string | undefined;
  const delivery = createReviewDelivery({
    sendMessage: (message, sendOptions) => pi.sendMessage(message, sendOptions),
    ...(options.warn !== undefined ? { warn: options.warn } : {}),
  });

  let listener!: ReviewListener;
  const onVerdict = (verdict: WatchVerdict): void => {
    if (listener.statusCanonical(verdict.path)?.state !== "watching") return;
    if (!delivery.enqueue(verdict)) return;
    delivery.recheck(lastCtx);
  };
  listener = createReviewListener({
    reviewWait: options.reviewWait,
    onVerdict,
    ...(options.warn !== undefined ? { warn: options.warn } : {}),
    ...(options.roundTimeoutMs !== undefined ? { roundTimeoutMs: options.roundTimeoutMs } : {}),
  });

  function notify(ctx: ExtensionContext | undefined, message: string): void {
    try {
      ctx?.ui?.notify(message, "warning");
    } catch {
      // Notifications are best-effort.
    }
  }

  function invalidateRoute(reason: "agent-changed" | "session-tree", ctx: ExtensionContext | undefined, agentName?: string): void {
    const watched = listener.statuses().filter((status) => status.state === "watching").length;
    const cleared = delivery.invalidate(reason);
    if (watched > 0) {
      void listener.stopAll(reason);
    }
    if (watched === 0 && cleared === 0) return;
    const parts: string[] = [];
    if (reason === "agent-changed") {
      parts.push(agentName !== undefined ? `excaly: agent changed to ${agentName}` : "excaly: agent changed");
    } else {
      parts.push("excaly: session branch changed");
    }
    if (watched > 0) parts.push(`stopped ${watched} watch${watched === 1 ? "" : "es"}`);
    if (cleared > 0) parts.push(`discarded ${cleared} pending review${cleared === 1 ? "" : "s"}`);
    notify(ctx, parts.join("; "));
  }

  pi.on("session_start", (_event, ctx) => {
    lastCtx = ctx;
  });

  pi.on("ui_prompt_start", (_event, ctx) => {
    lastCtx = ctx;
    delivery.beginPrompt();
  });

  pi.on("ui_prompt_end", (_event, ctx) => {
    lastCtx = ctx;
    delivery.endPrompt(ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    lastCtx = ctx;
    delivery.recheck(ctx);
  });

  pi.on("session_compact_failed", (_event, ctx) => {
    lastCtx = ctx;
    delivery.recheck(ctx);
  });

  pi.on("agent_settled", (_event, ctx) => {
    lastCtx = ctx;
    delivery.recheck(ctx);
  });

  pi.on("agent_start", (_event, ctx) => {
    lastCtx = ctx;
  });

  pi.on("session_tree", (_event, ctx) => {
    lastCtx = ctx;
    invalidateRoute("session-tree", ctx);
  });

  pi.events.on("agents:change", (data) => {
    const name = agentNameFrom(data);
    if (name === undefined || name === currentAgentName) return;
    const previous = currentAgentName;
    currentAgentName = name;
    if (previous === undefined) return;
    invalidateRoute("agent-changed", lastCtx, name);
  });

  return {
    listener,
    delivery,
    dispose() {
      return delivery.dispose();
    },
  };
}
