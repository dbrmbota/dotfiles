import { redactAuthenticatedUrls, type ExcalyAdapter } from "./cli.ts";
import type { ReviewDelivery } from "./delivery.ts";
import type { ReviewListener, WatchStatus } from "./listener.ts";
import { resolveScenePath } from "./path.ts";
import type { ProcessOutcome } from "./process.ts";

export const DEFAULT_OPEN_TIMEOUT_MS = 30_000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 30_000;
export const WATCH_STATUS_NOTICE = "Local listener state only; does not prove server-side review registration.";

export type FileMutationQueue = <T>(targetPath: string, fn: () => Promise<T>) => Promise<T>;

export interface SessionCoordinatorOptions {
  adapter: Pick<ExcalyAdapter, "run">;
  listener: ReviewListener;
  delivery: ReviewDelivery;
  fileMutationQueue: FileMutationQueue;
  openTimeoutMs?: number;
  closeTimeoutMs?: number;
  warn?: (message: string) => void;
}

export interface ServerOutcome {
  ok: boolean;
  outcome: "ready" | "failed" | "skipped";
  message?: string;
}

export interface CloseServerOutcome {
  ok: boolean;
  outcome: "closed" | "failed" | "skipped";
  message?: string;
}

export interface OpenListenerOutcome {
  ok: boolean;
  outcome: "started" | "reused" | "failed" | "skipped";
  status?: WatchStatus;
  error?: string;
}

export interface OpenSessionResult {
  ok: boolean;
  path: string;
  server: ServerOutcome;
  listener: OpenListenerOutcome;
  cleanupTracked: boolean;
  error?: string;
}

export interface WatchStatusResult {
  ok: boolean;
  scope: "path" | "all";
  path?: string;
  watches: WatchStatus[];
  cleanupPaths: string[];
  cleanupTracked?: boolean;
  notice: string;
  error?: string;
}

export interface UnwatchResult {
  ok: boolean;
  path: string;
  stopped: boolean;
  status?: WatchStatus;
  discarded: number;
  cleanupTracked: boolean;
  error?: string;
}

export interface CloseSessionResult {
  ok: boolean;
  path: string;
  stoppedListener: boolean;
  status?: WatchStatus;
  discarded: number;
  server: CloseServerOutcome;
  cleanupTracked: boolean;
  error?: string;
}

export interface ShutdownReport {
  reason: string;
  discarded: number;
  closed: string[];
  failures: Array<{ path: string; error: string }>;
  remaining: string[];
  listenerError?: string;
}

export interface SessionCoordinator {
  open(rawPath: string, options: { cwd: string; signal?: AbortSignal }): Promise<OpenSessionResult>;
  close(rawPath: string, options: { cwd: string; signal?: AbortSignal }): Promise<CloseSessionResult>;
  unwatch(rawPath: string, options: { cwd: string }): Promise<UnwatchResult>;
  watchStatus(rawPath: string | undefined, options: { cwd: string }): WatchStatusResult;
  cleanupPaths(): string[];
  isDisposed(): boolean;
  shutdown(reason?: string): Promise<ShutdownReport>;
}

interface CleanupEntry {
  cwd: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitize(text: string): string {
  return redactAuthenticatedUrls(text).trim();
}

function sanitizeStatus(status: WatchStatus): WatchStatus {
  if (status.state === "watching") return { ...status };
  if (status.detail === undefined) return { ...status };
  return { ...status, detail: sanitize(status.detail) };
}

function processFailureMessage(label: string, outcome: ProcessOutcome): string {
  const stderr = sanitize(outcome.stderr);
  if (!outcome.ok) return stderr !== "" ? stderr : sanitize(outcome.error.message);
  if (outcome.code !== 0) return stderr !== "" ? stderr : `${label} failed with exit code ${outcome.code}`;
  return "";
}

export function buildOpenArgs(path: string): string[] {
  return ["open", "--detach", "--", path];
}

export function buildCloseArgs(path: string): string[] {
  return ["close", "--", path];
}

export function createSessionCoordinator(options: SessionCoordinatorOptions): SessionCoordinator {
  const openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const cleanup = new Map<string, CleanupEntry>();
  const inFlightOpens = new Set<Promise<OpenSessionResult>>();
  let disposed = false;
  let shutdownPromise: Promise<ShutdownReport> | undefined;

  const warn = (message: string): void => {
    try {
      (options.warn ?? ((text: string) => console.warn(text)))(sanitize(message));
    } catch {
      // A warning sink must never break session management.
    }
  };

  const sortedCleanupPaths = (): string[] => [...cleanup.keys()].sort();

  function openSkipped(path: string, message: string): OpenSessionResult {
    return {
      ok: false,
      path,
      server: { ok: false, outcome: "skipped", message },
      listener: { ok: false, outcome: "skipped", error: message },
      cleanupTracked: false,
      error: message,
    };
  }

  function closeSkipped(path: string, message: string): CloseSessionResult {
    return {
      ok: false,
      path,
      stoppedListener: false,
      discarded: 0,
      server: { ok: false, outcome: "skipped", message },
      cleanupTracked: cleanup.has(path),
      error: message,
    };
  }

  async function runServerClose(
    path: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; message?: string; warning?: string }> {
    let outcome: ProcessOutcome;
    try {
      outcome = await options.adapter.run(buildCloseArgs(path), {
        cwd,
        timeoutMs: closeTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      return { ok: false, message: sanitize(errorMessage(error)) };
    }
    if (outcome.ok && outcome.code === 0) {
      const warning = sanitize(outcome.stderr);
      return warning === "" ? { ok: true } : { ok: true, warning };
    }
    return { ok: false, message: processFailureMessage("excaly close", outcome) };
  }

  async function performOpen(target: string, cwd: string, signal?: AbortSignal): Promise<OpenSessionResult> {
    let outcome: ProcessOutcome;
    try {
      outcome = await options.fileMutationQueue(target, () =>
        options.adapter.run(buildOpenArgs(target), {
          cwd,
          timeoutMs: openTimeoutMs,
          ...(signal !== undefined ? { signal } : {}),
        }),
      );
    } catch (error) {
      const message = sanitize(errorMessage(error));
      return {
        ok: false,
        path: target,
        server: { ok: false, outcome: "failed", message },
        listener: { ok: false, outcome: "skipped", error: "server open failed" },
        cleanupTracked: false,
        error: message,
      };
    }

    if (!outcome.ok || outcome.code !== 0) {
      const message = processFailureMessage("excaly open", outcome);
      return {
        ok: false,
        path: target,
        server: { ok: false, outcome: "failed", message },
        listener: { ok: false, outcome: "skipped", error: "server open failed" },
        cleanupTracked: false,
        error: message,
      };
    }

    const warning = sanitize(outcome.stderr);
    const canonicalResult = resolveScenePath(target, { cwd });
    const canonical = canonicalResult.ok ? canonicalResult.path.canonical : target;
    cleanup.set(canonical, { cwd });
    const server: ServerOutcome = {
      ok: true,
      outcome: "ready",
      ...(warning !== "" ? { message: warning } : {}),
    };
    const cleanupTracked = cleanup.has(canonical);

    if (disposed) {
      const message = "excaly session is shutting down";
      return {
        ok: false,
        path: canonical,
        server,
        listener: { ok: false, outcome: "skipped", error: message },
        cleanupTracked,
        error: message,
      };
    }

    let watched;
    try {
      watched = await options.listener.watch(canonical, { cwd });
    } catch (error) {
      const listenerError = sanitize(errorMessage(error));
      return {
        ok: false,
        path: canonical,
        server,
        listener: { ok: false, outcome: "failed", error: listenerError },
        cleanupTracked,
        error: `server ready but listener failed: ${listenerError}`,
      };
    }
    if (!watched.ok) {
      const listenerError = sanitize(watched.error.message);
      return {
        ok: false,
        path: canonical,
        server,
        listener: { ok: false, outcome: "failed", error: listenerError },
        cleanupTracked,
        error: `server ready but listener failed: ${listenerError}`,
      };
    }

    if (disposed) {
      try {
        await options.listener.stopCanonical(canonical, "session-shutdown");
      } catch {
        // Shutdown will retry stopAll; the server path is already tracked.
      }
      const message = "excaly session is shutting down";
      return {
        ok: false,
        path: canonical,
        server,
        listener: { ok: false, outcome: "skipped", error: message },
        cleanupTracked,
        error: message,
      };
    }

    return {
      ok: true,
      path: canonical,
      server,
      listener: {
        ok: true,
        outcome: watched.outcome,
        status: sanitizeStatus(watched.status),
      },
      cleanupTracked,
    };
  }

  function open(rawPath: string, openOptions: { cwd: string; signal?: AbortSignal }): Promise<OpenSessionResult> {
    if (disposed) {
      return Promise.resolve(openSkipped(sanitize(rawPath), "excaly session is shutting down"));
    }
    const resolved = resolveScenePath(rawPath, { cwd: openOptions.cwd });
    if (!resolved.ok) {
      return Promise.resolve(openSkipped(sanitize(rawPath), sanitize(resolved.error)));
    }
    const target = resolved.path.canonical;
    const pending = performOpen(target, openOptions.cwd, openOptions.signal);
    inFlightOpens.add(pending);
    void pending.then(
      () => inFlightOpens.delete(pending),
      () => inFlightOpens.delete(pending),
    );
    return pending;
  }

  async function close(rawPath: string, closeOptions: { cwd: string; signal?: AbortSignal }): Promise<CloseSessionResult> {
    if (disposed) {
      const resolved = resolveScenePath(rawPath, { cwd: closeOptions.cwd });
      const path = resolved.ok ? resolved.path.canonical : sanitize(rawPath);
      return closeSkipped(path, "excaly session is shutting down");
    }
    const resolved = resolveScenePath(rawPath, { cwd: closeOptions.cwd });
    if (!resolved.ok) {
      return closeSkipped(sanitize(rawPath), sanitize(resolved.error));
    }
    const canonical = resolved.path.canonical;
    let status: WatchStatus | undefined;
    let stoppedListener = false;
    let sideError: string | undefined;
    try {
      const stopped = await options.listener.stopCanonical(canonical, "closed");
      if (stopped !== undefined) {
        status = sanitizeStatus(stopped);
        stoppedListener = true;
      }
    } catch (error) {
      sideError = `listener stop failed: ${sanitize(errorMessage(error))}`;
    }
    let discarded = 0;
    try {
      discarded = options.delivery.invalidatePath(canonical, "closed");
    } catch (error) {
      sideError ??= `pending review invalidation failed: ${sanitize(errorMessage(error))}`;
    }

    const result = await runServerClose(canonical, closeOptions.cwd, closeOptions.signal);
    const base = {
      path: canonical,
      stoppedListener,
      ...(status !== undefined ? { status } : {}),
      discarded,
    };
    if (result.ok) {
      cleanup.delete(canonical);
      if (sideError !== undefined) {
        return {
          ok: false,
          ...base,
          server: { ok: true, outcome: "closed", ...(result.warning !== undefined ? { message: result.warning } : {}) },
          cleanupTracked: false,
          error: sideError,
        };
      }
      return {
        ok: true,
        ...base,
        server: { ok: true, outcome: "closed", ...(result.warning !== undefined ? { message: result.warning } : {}) },
        cleanupTracked: false,
      };
    }

    const error = result.message ?? "excaly close failed";
    const cleanupTracked = cleanup.has(canonical);
    const combined = sideError === undefined ? error : `${error}; ${sideError}`;
    return {
      ok: false,
      ...base,
      server: { ok: false, outcome: "failed", message: error },
      cleanupTracked,
      error: combined,
    };
  }

  async function unwatch(rawPath: string, unwatchOptions: { cwd: string }): Promise<UnwatchResult> {
    if (disposed) {
      return {
        ok: false,
        path: sanitize(rawPath),
        stopped: false,
        discarded: 0,
        cleanupTracked: false,
        error: "excaly session is shutting down",
      };
    }
    const resolved = resolveScenePath(rawPath, { cwd: unwatchOptions.cwd });
    if (!resolved.ok) {
      return {
        ok: false,
        path: sanitize(rawPath),
        stopped: false,
        discarded: 0,
        cleanupTracked: false,
        error: sanitize(resolved.error),
      };
    }
    const canonical = resolved.path.canonical;
    let status: WatchStatus | undefined;
    let stopped = false;
    let error: string | undefined;
    try {
      const stoppedStatus = await options.listener.stopCanonical(canonical, "unwatch");
      if (stoppedStatus !== undefined) {
        status = sanitizeStatus(stoppedStatus);
        stopped = true;
      }
    } catch (caught) {
      error = `listener stop failed: ${sanitize(errorMessage(caught))}`;
    }
    let discarded = 0;
    try {
      discarded = options.delivery.invalidatePath(canonical, "unwatch");
    } catch (caught) {
      error ??= `pending review invalidation failed: ${sanitize(errorMessage(caught))}`;
    }
    return {
      ok: error === undefined,
      path: canonical,
      stopped,
      ...(status !== undefined ? { status } : {}),
      discarded,
      cleanupTracked: cleanup.has(canonical),
      ...(error !== undefined ? { error } : {}),
    };
  }

  function watchStatus(rawPath: string | undefined, statusOptions: { cwd: string }): WatchStatusResult {
    if (rawPath === undefined) {
      return {
        ok: true,
        scope: "all",
        watches: options.listener.statuses().map(sanitizeStatus),
        cleanupPaths: sortedCleanupPaths(),
        notice: WATCH_STATUS_NOTICE,
      };
    }
    const resolved = resolveScenePath(rawPath, { cwd: statusOptions.cwd });
    if (!resolved.ok) {
      return {
        ok: false,
        scope: "path",
        path: sanitize(rawPath),
        watches: [],
        cleanupPaths: sortedCleanupPaths(),
        notice: WATCH_STATUS_NOTICE,
        error: sanitize(resolved.error),
      };
    }
    const canonical = resolved.path.canonical;
    const status = options.listener.statusCanonical(canonical);
    return {
      ok: true,
      scope: "path",
      path: canonical,
      watches: status === undefined ? [] : [sanitizeStatus(status)],
      cleanupPaths: sortedCleanupPaths(),
      cleanupTracked: cleanup.has(canonical),
      notice: WATCH_STATUS_NOTICE,
    };
  }

  function shutdown(reason = "session-shutdown"): Promise<ShutdownReport> {
    if (shutdownPromise !== undefined) return shutdownPromise;
    disposed = true;
    shutdownPromise = (async () => {
      let discarded = 0;
      let listenerError: string | undefined;
      try {
        discarded = options.delivery.dispose();
      } catch (error) {
        listenerError = sanitize(errorMessage(error));
        warn(`excaly: delivery disposal failed: ${listenerError}`);
      }

      const pendingOpens = [...inFlightOpens];
      const stopListeners = async (): Promise<void> => {
        try {
          await options.listener.stopAll(reason);
        } catch (error) {
          const message = sanitize(errorMessage(error));
          if (listenerError === undefined) {
            listenerError = message;
            warn(`excaly: listener shutdown failed: ${message}`);
          }
        }
      };

      await Promise.all([stopListeners(), ...pendingOpens.map((pending) => pending.catch(() => undefined))]);
      await stopListeners();

      const paths = sortedCleanupPaths();
      const results = await Promise.all(
        paths.map(async (path) => {
          const entry = cleanup.get(path);
          const result = await runServerClose(path, entry?.cwd ?? process.cwd());
          if (result.ok) {
            cleanup.delete(path);
            return { path, ok: true as const };
          }
          return { path, ok: false as const, error: result.message ?? "excaly close failed" };
        }),
      );
      const closed = results.filter((result) => result.ok).map((result) => result.path);
      const failures = results
        .filter((result): result is { path: string; ok: false; error: string } => !result.ok)
        .map((result) => ({ path: result.path, error: result.error }));
      return {
        reason,
        discarded,
        closed,
        failures,
        remaining: sortedCleanupPaths(),
        ...(listenerError !== undefined ? { listenerError } : {}),
      };
    })();
    return shutdownPromise;
  }

  return {
    open,
    close,
    unwatch,
    watchStatus,
    cleanupPaths: sortedCleanupPaths,
    isDisposed: () => disposed,
    shutdown,
  };
}
