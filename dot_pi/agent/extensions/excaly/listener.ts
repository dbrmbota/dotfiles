import {
  MAX_REVIEW_WAIT_TIMEOUT_MS,
  type ReviewWaitCallResult,
  type ReviewWaitCommandOptions,
} from "./cli.ts";
import { resolveScenePath } from "./path.ts";
import type { ReviewWaitOutput } from "./schema.ts";

export interface WatchVerdict {
  path: string;
  value: ReviewWaitOutput;
  stderr: string;
}

export type WatchStatus =
  | { path: string; state: "watching" }
  | { path: string; state: "stopped"; reason: string; detail?: string }
  | { path: string; state: "failed"; reason: string; detail?: string };

export type WatchStartResult =
  | { ok: true; outcome: "started" | "reused"; status: WatchStatus }
  | { ok: false; error: { kind: "path"; message: string } };

export interface ReviewListenerOptions {
  reviewWait: (path: string, options: ReviewWaitCommandOptions) => Promise<ReviewWaitCallResult>;
  onVerdict?: (verdict: WatchVerdict) => void | Promise<void>;
  warn?: (message: string) => void;
  roundTimeoutMs?: number;
}

export interface ReviewListener {
  watch(scenePath: string, options: { cwd: string }): Promise<WatchStartResult>;
  stop(scenePath: string, options: { cwd: string; reason: string }): Promise<WatchStatus | undefined>;
  stopCanonical(canonicalPath: string, reason: string): Promise<WatchStatus | undefined>;
  stopAll(reason: string): Promise<void>;
  status(scenePath: string, options: { cwd: string }): WatchStatus | undefined;
  statusCanonical(canonicalPath: string): WatchStatus | undefined;
  statuses(): WatchStatus[];
}

interface WatchEntry {
  path: string;
  cwd: string;
  controller: AbortController;
  stopped: boolean;
  loopRunning: boolean;
  status: WatchStatus;
  done: Promise<void>;
  resolveDone: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function snapshot(status: WatchStatus): WatchStatus {
  return { ...status };
}

export function createReviewListener(options: ReviewListenerOptions): ReviewListener {
  const roundTimeoutMs = options.roundTimeoutMs ?? MAX_REVIEW_WAIT_TIMEOUT_MS;
  if (!Number.isInteger(roundTimeoutMs) || roundTimeoutMs <= 0 || roundTimeoutMs > MAX_REVIEW_WAIT_TIMEOUT_MS) {
    throw new RangeError(`review listener round timeout must be a whole number up to ${MAX_REVIEW_WAIT_TIMEOUT_MS}ms`);
  }
  const entries = new Map<string, WatchEntry>();
  const warn = (message: string): void => {
    try {
      (options.warn ?? ((text: string) => console.warn(text)))(message);
    } catch {
      // A warning sink must never break the loop.
    }
  };

  function dispatchVerdict(entry: WatchEntry, outcome: Extract<ReviewWaitCallResult, { kind: "verdict" }>): void {
    if (!options.onVerdict) return;
    try {
      const result = options.onVerdict({ path: entry.path, value: outcome.value, stderr: outcome.stderr });
      if (result !== undefined && typeof (result as PromiseLike<void>).then === "function") {
        Promise.resolve(result).catch((error) => warn(`excaly review handler failed: ${errorMessage(error)}`));
      }
    } catch (error) {
      warn(`excaly review handler failed: ${errorMessage(error)}`);
    }
  }

  async function runLoop(entry: WatchEntry): Promise<void> {
    try {
      while (!entry.stopped && entries.get(entry.path) === entry) {
        let outcome: ReviewWaitCallResult;
        try {
          outcome = await options.reviewWait(entry.path, {
            cwd: entry.cwd,
            signal: entry.controller.signal,
            waitTimeoutMs: roundTimeoutMs,
          });
        } catch (error) {
          if (entry.stopped || entries.get(entry.path) !== entry) break;
          entry.status = {
            path: entry.path,
            state: "failed",
            reason: "unexpected-failure",
            detail: errorMessage(error),
          };
          break;
        }
        if (entry.stopped || entries.get(entry.path) !== entry) break;
        if (outcome.kind === "verdict") {
          dispatchVerdict(entry, outcome);
          continue;
        }
        if (outcome.kind === "timeout") continue;
        const error = outcome.error;
        if (error.kind === "cancelled") {
          entry.status = {
            path: entry.path,
            state: "failed",
            reason: "unexpected-failure",
            detail: error.message,
          };
          break;
        }
        if (error.kind === "invocation") {
          entry.status = {
            path: entry.path,
            state: "stopped",
            reason: "session-lost",
            detail: error.message,
          };
          break;
        }
        if (error.kind === "malformed" || error.kind === "schema") {
          entry.status = {
            path: entry.path,
            state: "failed",
            reason: "invalid-payload",
            detail: error.message,
          };
          break;
        }
        entry.status = {
          path: entry.path,
          state: "failed",
          reason: error.kind,
          detail: error.message,
        };
        break;
      }
    } finally {
      entry.loopRunning = false;
      entry.resolveDone();
    }
  }

  function createEntry(path: string, cwd: string): WatchEntry {
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    return {
      path,
      cwd,
      controller: new AbortController(),
      stopped: false,
      loopRunning: true,
      status: { path, state: "watching" },
      done,
      resolveDone,
    };
  }

  async function stopEntry(entry: WatchEntry, reason: string): Promise<WatchStatus> {
    entry.stopped = true;
    entry.status = { path: entry.path, state: "stopped", reason };
    if (entry.loopRunning) {
      entry.controller.abort();
      await entry.done;
      return snapshot(entry.status);
    }
    return snapshot(entry.status);
  }

  async function watch(scenePath: string, watchOptions: { cwd: string }): Promise<WatchStartResult> {
    const resolved = resolveScenePath(scenePath, { cwd: watchOptions.cwd });
    if (!resolved.ok) {
      return { ok: false, error: { kind: "path", message: resolved.error } };
    }
    const key = resolved.path.canonical;
    let existing = entries.get(key);
    while (existing !== undefined && existing.loopRunning && existing.stopped) {
      await existing.done;
      const current = entries.get(key);
      if (current !== existing) {
        existing = current;
        continue;
      }
      break;
    }
    existing = entries.get(key);
    if (existing !== undefined && existing.loopRunning && !existing.stopped) {
      return { ok: true, outcome: "reused", status: snapshot(existing.status) };
    }
    const entry = createEntry(key, watchOptions.cwd);
    entries.set(key, entry);
    void runLoop(entry);
    return { ok: true, outcome: "started", status: snapshot(entry.status) };
  }

  async function stopCanonical(canonicalPath: string, reason: string): Promise<WatchStatus | undefined> {
    const entry = entries.get(canonicalPath);
    if (entry === undefined) return undefined;
    return stopEntry(entry, reason);
  }

  return {
    watch,

    async stop(scenePath, stopOptions) {
      const resolved = resolveScenePath(scenePath, { cwd: stopOptions.cwd });
      if (!resolved.ok) return undefined;
      return stopCanonical(resolved.path.canonical, stopOptions.reason);
    },

    stopCanonical,

    async stopAll(reason) {
      const active = [...entries.values()].filter((entry) => entry.loopRunning || entry.status.state === "watching");
      await Promise.all(active.map((entry) => stopEntry(entry, reason)));
    },

    status(scenePath, statusOptions) {
      const resolved = resolveScenePath(scenePath, { cwd: statusOptions.cwd });
      if (!resolved.ok) return undefined;
      const entry = entries.get(resolved.path.canonical);
      return entry === undefined ? undefined : snapshot(entry.status);
    },

    statusCanonical(canonicalPath) {
      const entry = entries.get(canonicalPath);
      return entry === undefined ? undefined : snapshot(entry.status);
    },

    statuses() {
      return [...entries.values()]
        .map((entry) => snapshot(entry.status))
        .sort((left, right) => left.path.localeCompare(right.path));
    },
  };
}
