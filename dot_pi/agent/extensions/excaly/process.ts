import { spawn, type ChildProcess } from "node:child_process";
import { constants as osConstants } from "node:os";

export type ProcessErrorKind = "unavailable" | "spawn" | "cancelled" | "timeout" | "output-limit";

export interface ProcessError {
  kind: ProcessErrorKind;
  message: string;
}

export interface ProcessOptions {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  maxOutputBytes?: number;
}

interface ProcessOutcomeBase {
  stdout: string;
  stderr: string;
  killed: boolean;
  truncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
}

export type ProcessOutcome =
  | (ProcessOutcomeBase & { ok: true; code: number; error?: undefined })
  | (ProcessOutcomeBase & { ok: false; code: number | null; error: ProcessError });

export type ProcessRunner = (
  command: string,
  args: readonly string[],
  options: ProcessOptions,
) => Promise<ProcessOutcome>;

export type SpawnLike = typeof spawn;

export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const FORCE_KILL_DELAY_MS = 5_000;
const EXIT_STDIO_GRACE_MS = 100;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeFromSignal(signal: NodeJS.Signals | null): number | null {
  if (!signal) return null;
  return 128 + ((osConstants.signals as Record<string, number>)[signal] ?? 0);
}

function spawnFailure(error: unknown, command: string): ProcessError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") {
    return { kind: "unavailable", message: `${command} not found; install the Excaly CLI` };
  }
  if (code === "EACCES") {
    return { kind: "spawn", message: `${command} is not executable` };
  }
  return { kind: "spawn", message: `could not start ${command}: ${errorMessage(error)}` };
}

function emptyOutcome(error: ProcessError): ProcessOutcome {
  return {
    ok: false,
    code: null,
    error,
    stdout: "",
    stderr: "",
    killed: false,
    truncated: false,
    timedOut: false,
    cancelled: error.kind === "cancelled",
  };
}

export function createProcessRunner(spawnFn: SpawnLike = spawn): ProcessRunner {
  return (command, args, options) => {
    if (options.signal?.aborted) {
      return Promise.resolve(emptyOutcome({ kind: "cancelled", message: "command cancelled" }));
    }

    let child: ChildProcess;
    try {
      child = spawnFn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      return Promise.resolve(emptyOutcome(spawnFailure(error, command)));
    }

    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outputBytes = 0;
    let truncated = false;
    let killed = false;
    let settled = false;
    let exited = false;
    let stdoutEnded = false;
    let stderrEnded = false;
    let exitCode: number | null = null;
    let cause: ProcessErrorKind | null = null;
    let spawnError: ProcessError | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;

    const killProcess = () => {
      if (killed) return;
      killed = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // The process may already be gone.
      }
      forceKillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // The process may already be gone.
          }
        }
      }, FORCE_KILL_DELAY_MS);
      forceKillTimer.unref?.();
    };

    const markCause = (kind: ProcessErrorKind) => {
      if (cause === null) cause = kind;
    };

    const appendChunk = (chunk: Buffer, target: Buffer[]) => {
      if (truncated) return;
      const remaining = maxOutputBytes - outputBytes;
      if (chunk.length <= remaining) {
        target.push(chunk);
        outputBytes += chunk.length;
        return;
      }
      if (remaining > 0) target.push(chunk.subarray(0, remaining));
      outputBytes = maxOutputBytes;
      truncated = true;
      markCause("output-limit");
      child.stdout?.destroy();
      child.stderr?.destroy();
      killProcess();
    };

    let resolveOutcome!: (outcome: ProcessOutcome) => void;
    const promise = new Promise<ProcessOutcome>((resolve) => {
      resolveOutcome = resolve;
    });

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      options.signal?.removeEventListener("abort", onAbort);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
      child.stdout?.removeListener("data", onData);
      child.stderr?.removeListener("data", onData);
    };

    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const timedOut = cause === "timeout";
      const cancelled = cause === "cancelled";
      if (cause !== null || spawnError !== null) {
        const error =
          cause === "cancelled"
            ? { kind: "cancelled" as const, message: "command cancelled" }
            : cause === "timeout"
              ? { kind: "timeout" as const, message: `command timed out after ${options.timeoutMs ?? 0}ms` }
              : cause === "output-limit"
                ? { kind: "output-limit" as const, message: `command output exceeded ${maxOutputBytes} bytes` }
                : (spawnError ?? { kind: "spawn" as const, message: `could not start ${command}` });
        resolveOutcome({
          ok: false,
          code,
          error,
          stdout,
          stderr,
          killed,
          truncated,
          timedOut,
          cancelled,
        });
        return;
      }
      resolveOutcome({
        ok: true,
        code: code ?? 1,
        stdout,
        stderr,
        killed,
        truncated,
        timedOut,
        cancelled,
      });
    };

    function onAbort() {
      markCause("cancelled");
      killProcess();
    }

    function onData() {
      if (exited && !settled) armExitGrace();
    }

    function onStdoutEnd() {
      stdoutEnded = true;
      maybeFinishAfterExit();
    }

    function onStderrEnd() {
      stderrEnded = true;
      maybeFinishAfterExit();
    }

    function maybeFinishAfterExit() {
      if (exited && !settled && stdoutEnded && stderrEnded) {
        finalize(exitCode);
      }
    }

    function armExitGrace() {
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      exitGraceTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
      exitGraceTimer.unref?.();
    }

    function onError(error: Error) {
      spawnError = spawnFailure(error, command);
      finalize(null);
    }

    function onExit(code: number | null, signal: NodeJS.Signals | null) {
      exited = true;
      exitCode = code ?? codeFromSignal(signal);
      maybeFinishAfterExit();
      if (!settled) armExitGrace();
    }

    function onClose(code: number | null) {
      exited = true;
      if (code !== null) exitCode = code;
      finalize(exitCode);
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      appendChunk(chunk, stdoutChunks);
      onData();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      appendChunk(chunk, stderrChunks);
      onData();
    });
    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
    child.stdin?.on("error", () => {
      // Writing stdin can race a process that exits immediately.
    });

    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin, "utf8");
    } else {
      child.stdin?.end();
    }

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        markCause("timeout");
        killProcess();
      }, options.timeoutMs);
      timeoutTimer.unref?.();
    }

    return promise;
  };
}
