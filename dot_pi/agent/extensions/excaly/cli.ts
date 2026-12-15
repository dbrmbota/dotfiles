import { createProcessRunner, type ProcessError, type ProcessOutcome, type ProcessRunner } from "./process.ts";
import {
  type NotesListOutput,
  type OutputValidator,
  type RenderOutput,
  type ReviewWaitOutput,
  type SchemaName,
  type SchemaOutputMap,
  type VerifyOutput,
  validateSchemaOutput,
} from "./schema.ts";

export type CliErrorKind =
  | "unavailable"
  | "spawn"
  | "cancelled"
  | "timeout"
  | "output-limit"
  | "invocation"
  | "exit"
  | "malformed"
  | "schema"
  | "validator-unavailable";

export interface CliError {
  kind: CliErrorKind;
  message: string;
  exitCode?: number;
}

export type CliResult<T> =
  | { ok: true; value: T; exitCode: number; stderr: string }
  | { ok: false; error: CliError; stderr: string; exitCode?: number };

export type ReviewWaitCallResult =
  | { kind: "verdict"; value: ReviewWaitOutput; stderr: string }
  | { kind: "timeout"; message: string; stderr: string }
  | { kind: "error"; error: CliError; stderr: string };

export interface BaseCallOptions {
  cwd: string;
  signal?: AbortSignal;
}

export interface QueryCommandOptions extends BaseCallOptions {
  processTimeoutMs?: number;
}

export interface InspectCommandOptions extends QueryCommandOptions {
  selected?: boolean;
  frame?: string;
}

export interface RenderCommandOptions extends BaseCallOptions {
  frame?: string;
  elements?: readonly string[];
  scale?: number;
  background?: "scene" | "transparent";
  cliTimeoutMs?: number;
  processTimeoutMs?: number;
}

export interface ReviewWaitCommandOptions extends BaseCallOptions {
  waitTimeoutMs?: number;
  processTimeoutMs?: number;
}

export interface RunOptions extends BaseCallOptions {
  timeoutMs?: number;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  maxOutputBytes?: number;
}

export interface ExcalyAdapter {
  run(args: readonly string[], options: RunOptions): Promise<ProcessOutcome>;
  verifyFile(path: string, options: QueryCommandOptions): Promise<CliResult<VerifyOutput>>;
  verifyStdin(scene: string, options: QueryCommandOptions): Promise<CliResult<VerifyOutput>>;
  inspect(path: string, options: InspectCommandOptions): Promise<CliResult<SchemaOutputMap["inspect"]>>;
  render(path: string, output: string, options: RenderCommandOptions): Promise<CliResult<RenderOutput>>;
  notesList(path: string, options: QueryCommandOptions): Promise<CliResult<NotesListOutput>>;
  reviewWait(path: string, options: ReviewWaitCommandOptions): Promise<ReviewWaitCallResult>;
}

export interface ExcalyAdapterOptions {
  command?: string;
  runner?: ProcessRunner;
  validator?: OutputValidator;
}

export const DEFAULT_QUERY_TIMEOUT_MS = 30_000;
export const STARTUP_GRACE_MS = 5_000;
export const DEFAULT_RENDER_TIMEOUT_MS = 15_000;
export const MAX_RENDER_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_REVIEW_WAIT_TIMEOUT_MS = 30 * 60_000;
export const MAX_REVIEW_WAIT_TIMEOUT_MS = 24 * 60 * 60_000;

const AUTH_URL_PATTERN = /\bhttps?:\/\/[^\s"'<>]+/gi;

export function redactAuthenticatedUrls(text: string): string {
  return text.replace(AUTH_URL_PATTERN, (candidate) => {
    try {
      const url = new URL(candidate);
      const hasToken = [...url.searchParams.keys()].some((key) => key.toLowerCase() === "token");
      if (hasToken || url.username !== "" || url.password !== "") return "[redacted excaly URL]";
    } catch {
      return candidate;
    }
    return candidate;
  });
}

function cleanStderr(stderr: string): string {
  return redactAuthenticatedUrls(stderr).trim();
}

function processFailure(error: ProcessError, stderr: string): { error: CliError; stderr: string } {
  return {
    error: { kind: error.kind, message: redactAuthenticatedUrls(error.message) },
    stderr: cleanStderr(stderr),
  };
}

function invalidInvocation(message: string): { ok: false; error: CliError; stderr: string } {
  return { ok: false, error: { kind: "invocation", message }, stderr: "" };
}

function validateBoundedTimeout(value: number | undefined, fallback: number, label: string): number | CliError {
  const timeout = value ?? fallback;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    return { kind: "invocation", message: `${label} must be a positive finite number of milliseconds` };
  }
  return timeout;
}

function parseJsonOutput(raw: string, label: string): { ok: true; value: unknown } | { ok: false; error: CliError } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, error: { kind: "malformed", message: `${label} returned malformed JSON` } };
  }
}

async function validateOutput<K extends SchemaName>(
  validator: OutputValidator,
  name: K,
  value: unknown,
): Promise<{ ok: true; value: SchemaOutputMap[K] } | { ok: false; error: CliError }> {
  const result = await validator(name, value);
  if (result.ok) return result;
  return { ok: false, error: { kind: result.kind, message: redactAuthenticatedUrls(result.error) } };
}

export function buildVerifyArgs(source: string): string[] {
  return ["verify", "--json", "--", source];
}

export function buildInspectArgs(path: string, options: { selected?: boolean; frame?: string }): string[] {
  const args = ["inspect", "--json"];
  if (options.selected) args.push("--selected");
  if (options.frame !== undefined) args.push("--frame", options.frame);
  args.push("--", path);
  return args;
}

export function buildNotesListArgs(path: string): string[] {
  return ["notes", "list", "--json", "--", path];
}

export function buildReviewWaitArgs(path: string, waitTimeoutMs: number): string[] {
  return ["review", "wait", "--json", "--timeout", `${waitTimeoutMs}ms`, "--", path];
}

export function buildRenderArgs(
  path: string,
  output: string,
  options: {
    frame?: string;
    elements?: readonly string[];
    scale?: number;
    background?: "scene" | "transparent";
    cliTimeoutMs: number;
  },
): string[] {
  const args = ["render", "--json", "-o", output];
  if (options.frame !== undefined) args.push("--frame", options.frame);
  for (const element of options.elements ?? []) args.push("--elements", element);
  if (options.scale !== undefined) args.push("--scale", String(options.scale));
  if (options.background !== undefined) args.push("--background", options.background);
  args.push("--timeout", `${options.cliTimeoutMs}ms`, "--", path);
  return args;
}

export function createExcalyAdapter(options: ExcalyAdapterOptions = {}): ExcalyAdapter {
  const command = options.command ?? "excaly";
  const runner = options.runner ?? createProcessRunner();
  const validator = options.validator ?? validateSchemaOutput;

  const runProcess = (
    args: readonly string[],
    argsOptions: { cwd: string; signal?: AbortSignal; timeoutMs?: number; stdin?: string; env?: NodeJS.ProcessEnv; maxOutputBytes?: number },
  ): Promise<ProcessOutcome> =>
    runner(command, args, {
      cwd: argsOptions.cwd,
      signal: argsOptions.signal,
      timeoutMs: argsOptions.timeoutMs,
      stdin: argsOptions.stdin,
      env: argsOptions.env,
      maxOutputBytes: argsOptions.maxOutputBytes,
    });

  async function parseAndValidate<K extends SchemaName>(
    outcome: ProcessOutcome & { ok: true },
    name: K,
    label: string,
    okCodes: readonly number[],
  ): Promise<CliResult<SchemaOutputMap[K]>> {
    const stderr = cleanStderr(outcome.stderr);
    if (!okCodes.includes(outcome.code)) {
      return {
        ok: false,
        stderr,
        exitCode: outcome.code,
        error: {
          kind: name === "verify" || name === "review-wait" ? "invocation" : "exit",
          message: stderr !== "" ? stderr : `${label} failed with exit code ${outcome.code}`,
          exitCode: outcome.code,
        },
      };
    }
    const parsed = parseJsonOutput(outcome.stdout, label);
    if (!parsed.ok) return { ok: false, error: parsed.error, stderr, exitCode: outcome.code };
    const validated = await validateOutput(validator, name, parsed.value);
    if (!validated.ok) return { ok: false, error: validated.error, stderr, exitCode: outcome.code };
    return { ok: true, value: validated.value, exitCode: outcome.code, stderr };
  }

  async function query<K extends SchemaName>(
    args: readonly string[],
    name: K,
    options: QueryCommandOptions,
    label: string,
  ): Promise<CliResult<SchemaOutputMap[K]>> {
    const timeout = validateBoundedTimeout(options.processTimeoutMs, DEFAULT_QUERY_TIMEOUT_MS, "process timeout");
    if (typeof timeout !== "number") return { ok: false, error: timeout, stderr: "" };
    const outcome = await runProcess(args, { cwd: options.cwd, signal: options.signal, timeoutMs: timeout });
    if (!outcome.ok) {
      const failure = processFailure(outcome.error, outcome.stderr);
      return { ok: false, error: failure.error, stderr: failure.stderr };
    }
    return parseAndValidate(outcome, name, label, [0]);
  }

  return {
    run(args, runOptions) {
      return runProcess(args, runOptions);
    },

    async verifyFile(path, verifyOptions) {
      const timeout = validateBoundedTimeout(verifyOptions.processTimeoutMs, DEFAULT_QUERY_TIMEOUT_MS, "process timeout");
      if (typeof timeout !== "number") return { ok: false, error: timeout, stderr: "" };
      const outcome = await runProcess(buildVerifyArgs(path), {
        cwd: verifyOptions.cwd,
        signal: verifyOptions.signal,
        timeoutMs: timeout,
      });
      if (!outcome.ok) {
        const failure = processFailure(outcome.error, outcome.stderr);
        return { ok: false, error: failure.error, stderr: failure.stderr };
      }
      return parseAndValidate(outcome, "verify", "excaly verify", [0, 1]);
    },

    async verifyStdin(scene, verifyOptions) {
      const timeout = validateBoundedTimeout(verifyOptions.processTimeoutMs, DEFAULT_QUERY_TIMEOUT_MS, "process timeout");
      if (typeof timeout !== "number") return { ok: false, error: timeout, stderr: "" };
      const outcome = await runProcess(buildVerifyArgs("-"), {
        cwd: verifyOptions.cwd,
        signal: verifyOptions.signal,
        timeoutMs: timeout,
        stdin: scene,
      });
      if (!outcome.ok) {
        const failure = processFailure(outcome.error, outcome.stderr);
        return { ok: false, error: failure.error, stderr: failure.stderr };
      }
      return parseAndValidate(outcome, "verify", "excaly verify", [0, 1]);
    },

    inspect(path, inspectOptions) {
      const args = buildInspectArgs(path, inspectOptions);
      if (typeof inspectOptions.frame === "string" && inspectOptions.frame.trim() === "") {
        return Promise.resolve(invalidInvocation("inspect frame must not be blank"));
      }
      return query(args, "inspect", inspectOptions, "excaly inspect");
    },

    render(path, output, renderOptions) {
      if (renderOptions.frame !== undefined && renderOptions.elements !== undefined && renderOptions.elements.length > 0) {
        return Promise.resolve(invalidInvocation("render cannot combine frame with element ids"));
      }
      if (renderOptions.scale !== undefined && (!Number.isFinite(renderOptions.scale) || renderOptions.scale <= 0)) {
        return Promise.resolve(invalidInvocation("render scale must be a finite number above 0"));
      }
      if (
        renderOptions.background !== undefined &&
        renderOptions.background !== "scene" &&
        renderOptions.background !== "transparent"
      ) {
        return Promise.resolve(invalidInvocation("render background must be scene or transparent"));
      }
      const cliTimeoutMs = validateBoundedTimeout(
        renderOptions.cliTimeoutMs,
        DEFAULT_RENDER_TIMEOUT_MS,
        "render timeout",
      );
      if (typeof cliTimeoutMs !== "number") return Promise.resolve({ ok: false, error: cliTimeoutMs, stderr: "" });
      if (cliTimeoutMs > MAX_RENDER_TIMEOUT_MS) {
        return Promise.resolve(invalidInvocation(`render timeout must not exceed ${MAX_RENDER_TIMEOUT_MS}ms`));
      }
      const processTimeoutMs = validateBoundedTimeout(
        renderOptions.processTimeoutMs,
        cliTimeoutMs + STARTUP_GRACE_MS,
        "render process timeout",
      );
      if (typeof processTimeoutMs !== "number") return Promise.resolve({ ok: false, error: processTimeoutMs, stderr: "" });
      const args = buildRenderArgs(path, output, {
        frame: renderOptions.frame,
        elements: renderOptions.elements,
        scale: renderOptions.scale,
        background: renderOptions.background,
        cliTimeoutMs,
      });
      return (async () => {
        const outcome = await runProcess(args, {
          cwd: renderOptions.cwd,
          signal: renderOptions.signal,
          timeoutMs: processTimeoutMs,
        });
        if (!outcome.ok) {
          const failure = processFailure(outcome.error, outcome.stderr);
          return { ok: false, error: failure.error, stderr: failure.stderr };
        }
        return parseAndValidate(outcome, "render", "excaly render", [0]);
      })();
    },

    notesList(path, notesOptions) {
      return query(buildNotesListArgs(path), "notes-list", notesOptions, "excaly notes list");
    },

    async reviewWait(path, waitOptions): Promise<ReviewWaitCallResult> {
      const waitTimeoutMs = validateBoundedTimeout(
        waitOptions.waitTimeoutMs,
        DEFAULT_REVIEW_WAIT_TIMEOUT_MS,
        "review wait timeout",
      );
      if (typeof waitTimeoutMs !== "number") return { kind: "error", error: waitTimeoutMs, stderr: "" };
      if (!Number.isInteger(waitTimeoutMs) || waitTimeoutMs > MAX_REVIEW_WAIT_TIMEOUT_MS) {
        return {
          kind: "error",
          error: {
            kind: "invocation",
            message: `review wait timeout must be a whole number of milliseconds up to ${MAX_REVIEW_WAIT_TIMEOUT_MS}ms`,
          },
          stderr: "",
        };
      }
      const processTimeoutMs = validateBoundedTimeout(
        waitOptions.processTimeoutMs,
        waitTimeoutMs + STARTUP_GRACE_MS,
        "review wait process timeout",
      );
      if (typeof processTimeoutMs !== "number") return { kind: "error", error: processTimeoutMs, stderr: "" };
      const outcome = await runProcess(buildReviewWaitArgs(path, waitTimeoutMs), {
        cwd: waitOptions.cwd,
        signal: waitOptions.signal,
        timeoutMs: processTimeoutMs,
      });
      if (!outcome.ok) {
        const failure = processFailure(outcome.error, outcome.stderr);
        return { kind: "error", error: failure.error, stderr: failure.stderr };
      }
      const stderr = cleanStderr(outcome.stderr);
      if (outcome.code === 1) {
        return {
          kind: "timeout",
          message: stderr !== "" ? stderr : `excaly review wait timed out after ${waitTimeoutMs}ms`,
          stderr,
        };
      }
      if (outcome.code !== 0) {
        return {
          kind: "error",
          error: {
            kind: "invocation",
            message: stderr !== "" ? stderr : `excaly review wait failed with exit code ${outcome.code}`,
            exitCode: outcome.code,
          },
          stderr,
        };
      }
      const parsed = parseJsonOutput(outcome.stdout, "excaly review wait");
      if (!parsed.ok) return { kind: "error", error: parsed.error, stderr };
      const validated = await validateOutput(validator, "review-wait", parsed.value);
      if (!validated.ok) return { kind: "error", error: validated.error, stderr };
      return { kind: "verdict", value: validated.value, stderr };
    },
  };
}
