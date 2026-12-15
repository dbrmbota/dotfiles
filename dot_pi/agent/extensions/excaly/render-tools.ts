import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { MAX_RENDER_TIMEOUT_MS, redactAuthenticatedUrls, type ExcalyAdapter } from "./cli.ts";
import { authorizeExportDestination, resolvePermissionServiceFromGlobal, type PermissionResolver } from "./export-policy.ts";
import { resolveScenePath } from "./path.ts";
import type { FileMutationQueue } from "./session.ts";

export const RENDER_TOOL_NAME = "excaly_render";
export const RENDER_TOOL_NAMES = [RENDER_TOOL_NAME] as const;

export interface RenderToolsDeps {
  adapter: Pick<ExcalyAdapter, "render">;
  fileMutationQueue: FileMutationQueue;
  resolvePermissions?: PermissionResolver;
}

export interface RenderToolError {
  kind: string;
  message: string;
}

export interface RenderImage {
  type: "image";
  data: string;
  mimeType: "image/png";
}

export interface RenderToolResult {
  ok: boolean;
  path: string;
  output?: string;
  format?: "png" | "svg";
  width?: number;
  height?: number;
  managed?: boolean;
  image?: RenderImage;
  stderr?: string;
  error?: RenderToolError;
}

interface RenderParams {
  path?: string;
  output?: string;
  frame?: string;
  elements?: string[];
  scale?: number;
  background?: "scene" | "transparent";
  timeoutMs?: number;
}

interface ValidatedRender {
  scenePath: string;
  outputPath?: string;
  explicit: boolean;
  frame?: string;
  elements?: string[];
  scale?: number;
  background?: "scene" | "transparent";
  timeoutMs?: number;
}

const EXCALY_NAMESPACE = {
  name: "excaly",
  description: "Excaly browser scene sessions and continuous review delivery",
} as const;

const ERROR_SCHEMA = {
  type: "object",
  required: ["kind", "message"],
  properties: {
    kind: { type: "string" },
    message: { type: "string" },
  },
} as const;

const IMAGE_SCHEMA = {
  type: "object",
  required: ["type", "data", "mimeType"],
  properties: {
    type: { type: "string", enum: ["image"] },
    data: { type: "string" },
    mimeType: { type: "string", enum: ["image/png"] },
  },
} as const;

const RENDER_INPUT_SCHEMA = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Path to the saved .excalidraw scene to render",
    },
    output: {
      type: "string",
      description:
        "Optional explicit .png or .svg export destination. Omit for a private temporary PNG preview that is cleaned up after reading.",
    },
    frame: {
      type: "string",
      description: "Frame ID or case-insensitive frame name to render; mutually exclusive with elements",
    },
    elements: {
      type: "array",
      items: { type: "string" },
      description: "Element IDs to crop to; mutually exclusive with frame",
    },
    scale: {
      type: "number",
      description: "Scale factor, a finite number above 0",
    },
    background: {
      type: "string",
      enum: ["scene", "transparent"],
      description: "Render background",
    },
    timeoutMs: {
      type: "number",
      minimum: 1,
      maximum: MAX_RENDER_TIMEOUT_MS,
      description: "Render timeout budget in milliseconds (up to 300000)",
    },
  },
  required: ["path"],
} as const;

const RENDER_OUTPUT_SCHEMA = {
  type: "object",
  required: ["ok", "path"],
  properties: {
    ok: { type: "boolean" },
    path: { type: "string" },
    output: { type: "string" },
    format: { type: "string", enum: ["png", "svg"] },
    width: { type: "number" },
    height: { type: "number" },
    managed: { type: "boolean" },
    image: IMAGE_SCHEMA,
    stderr: { type: "string" },
    error: ERROR_SCHEMA,
  },
} as const;

function sanitize(text: string): string {
  return redactAuthenticatedUrls(text).trim();
}

function clipLine(value: string, max = 4000): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, Math.max(0, max - 3))}...`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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

function renderToolResult(text: string, structured: RenderToolResult, isError: boolean) {
  const { image, ...rest } = structured;
  const clean = redactValue(rest) as RenderToolResult;
  if (image !== undefined) {
    clean.image = { type: "image", data: image.data, mimeType: "image/png" };
  }
  const content: Array<{ type: "text"; text: string } | RenderImage> = [
    { type: "text", text: redactAuthenticatedUrls(text) },
  ];
  if (clean.image !== undefined) content.push(clean.image);
  return {
    content,
    details: clean,
    structuredContent: clean,
    ...(isError ? { isError: true as const } : {}),
  };
}

function renderContent(result: RenderToolResult): string {
  if (!result.ok) {
    const destination = result.output === undefined ? "" : ` -> ${result.output}`;
    return clipLine(
      `Render failed for ${result.path}${destination}: ${result.error?.message ?? "unknown error"}`,
    );
  }
  const dimensions =
    result.width !== undefined && result.height !== undefined ? `${result.width}x${result.height}` : "unknown size";
  const destination = result.output ?? "output";
  const cleanup = result.managed === true ? "temporary preview cleaned up" : "explicit export kept";
  const warning = result.stderr === undefined ? "" : ` CLI warning: ${clipLine(result.stderr, 500)}.`;
  return clipLine(
    `Rendered ${result.path} -> ${destination} (${result.format ?? "unknown"}, ${dimensions}); ${cleanup}.${warning}`,
    4000,
  );
}

function failureResult(
  path: string,
  error: RenderToolError,
  extra: Pick<RenderToolResult, "output" | "stderr"> = {},
): RenderToolResult {
  return {
    ok: false,
    path: sanitize(path),
    ...(extra.output !== undefined ? { output: extra.output } : {}),
    ...(extra.stderr !== undefined && extra.stderr !== "" ? { stderr: extra.stderr } : {}),
    error: { kind: error.kind, message: sanitize(error.message) },
  };
}

function validateRenderParams(
  params: RenderParams,
  cwd: string,
): { ok: true; value: ValidatedRender } | { ok: false; result: RenderToolResult } {
  const rawPath = params?.path;
  if (typeof rawPath !== "string") {
    return {
      ok: false,
      result: failureResult("", { kind: "invocation", message: "excaly_render requires a string path" }),
    };
  }
  const sceneResolved = resolveScenePath(rawPath, { cwd });
  if (!sceneResolved.ok) {
    return { ok: false, result: failureResult(rawPath, { kind: "path", message: sceneResolved.error }) };
  }
  const scenePath = sceneResolved.path.canonical;

  let frame: string | undefined;
  if (params.frame !== undefined) {
    if (typeof params.frame !== "string") {
      return { ok: false, result: failureResult(scenePath, { kind: "invocation", message: "render frame must be a string" }) };
    }
    if (params.frame.trim() === "") {
      return { ok: false, result: failureResult(scenePath, { kind: "invocation", message: "render frame must not be blank" }) };
    }
    frame = params.frame;
  }

  let elements: string[] | undefined;
  if (params.elements !== undefined) {
    if (!Array.isArray(params.elements) || params.elements.some((value) => typeof value !== "string")) {
      return { ok: false, result: failureResult(scenePath, { kind: "invocation", message: "render elements must be an array of strings" }) };
    }
    if (params.elements.some((value) => value.trim() === "")) {
      return { ok: false, result: failureResult(scenePath, { kind: "invocation", message: "render element IDs must not be blank" }) };
    }
    elements = [...params.elements];
  }
  if (frame !== undefined && elements !== undefined && elements.length > 0) {
    return {
      ok: false,
      result: failureResult(scenePath, { kind: "invocation", message: "render cannot combine frame with element IDs" }),
    };
  }

  let scale: number | undefined;
  if (params.scale !== undefined) {
    if (typeof params.scale !== "number" || !Number.isFinite(params.scale) || params.scale <= 0) {
      return {
        ok: false,
        result: failureResult(scenePath, { kind: "invocation", message: "render scale must be a finite number above 0" }),
      };
    }
    scale = params.scale;
  }

  let background: "scene" | "transparent" | undefined;
  if (params.background !== undefined) {
    if (params.background !== "scene" && params.background !== "transparent") {
      return {
        ok: false,
        result: failureResult(scenePath, { kind: "invocation", message: "render background must be scene or transparent" }),
      };
    }
    background = params.background;
  }

  let timeoutMs: number | undefined;
  if (params.timeoutMs !== undefined) {
    if (typeof params.timeoutMs !== "number" || !Number.isFinite(params.timeoutMs) || params.timeoutMs <= 0) {
      return {
        ok: false,
        result: failureResult(scenePath, {
          kind: "invocation",
          message: "render timeout must be a positive finite number of milliseconds",
        }),
      };
    }
    if (params.timeoutMs > MAX_RENDER_TIMEOUT_MS) {
      return {
        ok: false,
        result: failureResult(scenePath, {
          kind: "invocation",
          message: `render timeout must not exceed ${MAX_RENDER_TIMEOUT_MS}ms`,
        }),
      };
    }
    timeoutMs = params.timeoutMs;
  }

  let outputPath: string | undefined;
  let explicit = false;
  if (params.output !== undefined) {
    if (typeof params.output !== "string") {
      return { ok: false, result: failureResult(scenePath, { kind: "invocation", message: "render output must be a string" }) };
    }
    const outputResolved = resolveScenePath(params.output, { cwd });
    if (!outputResolved.ok) {
      return {
        ok: false,
        result: failureResult(scenePath, { kind: "path", message: `output path: ${outputResolved.error}` }),
      };
    }
    outputPath = outputResolved.path.canonical;
    if (!/\.(png|svg)$/i.test(outputPath)) {
      const extension = outputPath.includes(".") ? outputPath.slice(outputPath.lastIndexOf(".")) : "";
      return {
        ok: false,
        result: failureResult(scenePath, {
          kind: "invocation",
          message: `unsupported output extension ${JSON.stringify(extension)} (use .png or .svg)`,
        }),
      };
    }
    explicit = true;
  }

  return {
    ok: true,
    value: {
      scenePath,
      ...(outputPath !== undefined ? { outputPath } : {}),
      explicit,
      ...(frame !== undefined ? { frame } : {}),
      ...(elements !== undefined ? { elements } : {}),
      ...(scale !== undefined ? { scale } : {}),
      ...(background !== undefined ? { background } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    },
  };
}

function sessionIdFromContext(ctx: ExtensionToolContext): string | undefined {
  try {
    const manager = ctx?.sessionManager as { getSessionId?: () => string } | undefined;
    const id = manager?.getSessionId?.();
    return typeof id === "string" && id !== "" ? id : undefined;
  } catch {
    return undefined;
  }
}

function renderToolResultError(
  validated: ValidatedRender,
  error: RenderToolError,
  extra: Pick<RenderToolResult, "output" | "stderr"> = {},
): RenderToolResult {
  return failureResult(validated.scenePath, error, extra);
}

export function createRenderToolDefinitions(deps: RenderToolsDeps): ToolDefinition[] {
  const { adapter } = deps;
  const resolvePermissions = deps.resolvePermissions ?? resolvePermissionServiceFromGlobal;

  const renderTool = {
    name: RENDER_TOOL_NAME,
    label: "Render Excaly Scene",
    description:
      "Render a saved .excalidraw scene to PNG or SVG. Without output, renders a private temporary PNG preview and returns it in content and structuredContent.image, then cleans up the temporary file. Explicit .png/.svg output is checked against permission policy, written under the file mutation queue, and never deleted. SVG returns metadata only.",
    parameters: RENDER_INPUT_SCHEMA,
    outputSchema: RENDER_OUTPUT_SCHEMA,
    namespace: EXCALY_NAMESPACE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    executionMode: "sequential" as const,
    async execute(
      _toolCallId: string,
      params: RenderParams,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: ExtensionToolContext,
    ) {
      const validated = validateRenderParams(params ?? {}, ctx.cwd);
      if (!validated.ok) {
        const result = validated.result;
        return renderToolResult(renderContent(result), result, true);
      }
      const value = validated.value;

      if (value.explicit && value.outputPath !== undefined) {
        const sessionId = sessionIdFromContext(ctx);
        const ui = ctx?.ui;
        const confirm =
          typeof ui?.confirm === "function"
            ? (title: string, message: string) => ui.confirm(title, message)
            : undefined;
        let authorization;
        try {
          authorization = await authorizeExportDestination({
            outputPath: value.outputPath,
            ...(sessionId !== undefined ? { sessionId } : {}),
            resolveService: resolvePermissions,
            hasUI: ctx.hasUI === true,
            ...(confirm !== undefined ? { confirm } : {}),
          });
        } catch (error) {
          const result = renderToolResultError(
            value,
            { kind: "permission-unavailable", message: sanitize(errorMessage(error)) },
            { output: value.outputPath },
          );
          return renderToolResult(renderContent(result), result, true);
        }
        if (!authorization.allowed) {
          const result = renderToolResultError(
            value,
            authorization.error ?? { kind: "permission-denied", message: "explicit export was not authorized" },
            { output: value.outputPath },
          );
          return renderToolResult(renderContent(result), result, true);
        }
      }

      let previewDir: string | undefined;
      let renderOutputPath: string;
      if (value.explicit && value.outputPath !== undefined) {
        renderOutputPath = value.outputPath;
      } else {
        try {
          previewDir = await mkdtemp(join(tmpdir(), "excaly-render-"));
          renderOutputPath = join(previewDir, "preview.png");
        } catch (error) {
          const result = renderToolResultError(value, {
            kind: "temp-create",
            message: `could not create temporary preview directory: ${sanitize(errorMessage(error))}`,
          });
          return renderToolResult(renderContent(result), result, true);
        }
      }

      try {
        const options = {
          cwd: ctx.cwd,
          ...(value.frame !== undefined ? { frame: value.frame } : {}),
          ...(value.elements !== undefined ? { elements: value.elements } : {}),
          ...(value.scale !== undefined ? { scale: value.scale } : {}),
          ...(value.background !== undefined ? { background: value.background } : {}),
          ...(value.timeoutMs !== undefined ? { cliTimeoutMs: value.timeoutMs } : {}),
          ...(signal !== undefined ? { signal } : {}),
        };
        let cliResult;
        try {
          const runRender = () => adapter.render(value.scenePath, renderOutputPath, options);
          cliResult = value.explicit
            ? await deps.fileMutationQueue(renderOutputPath, runRender)
            : await runRender();
        } catch (error) {
          const result = renderToolResultError(
            value,
            { kind: "unexpected", message: sanitize(errorMessage(error)) },
            { ...(value.explicit ? { output: renderOutputPath } : {}) },
          );
          return renderToolResult(renderContent(result), result, true);
        }
        if (!cliResult.ok) {
          const result = renderToolResultError(
            value,
            { kind: cliResult.error.kind, message: cliResult.error.message },
            {
              ...(value.explicit ? { output: renderOutputPath } : {}),
              ...(cliResult.stderr !== "" ? { stderr: cliResult.stderr } : {}),
            },
          );
          return renderToolResult(renderContent(result), result, true);
        }

        const rendered = cliResult.value;
        const baseResult: RenderToolResult = {
          ok: true,
          path: value.scenePath,
          output: rendered.path,
          format: rendered.format,
          width: rendered.width,
          height: rendered.height,
          managed: !value.explicit,
          ...(cliResult.stderr !== "" ? { stderr: cliResult.stderr } : {}),
        };

        if (rendered.format === "png") {
          let bytes: Buffer;
          try {
            bytes = await readFile(renderOutputPath);
          } catch (error) {
            const result = renderToolResultError(
              value,
              {
                kind: "output-read",
                message: `could not read rendered PNG: ${sanitize(errorMessage(error))}`,
              },
              { output: renderOutputPath },
            );
            return renderToolResult(renderContent(result), result, true);
          }
          baseResult.image = {
            type: "image",
            data: bytes.toString("base64"),
            mimeType: "image/png",
          };
        }

        return renderToolResult(renderContent(baseResult), baseResult, false);
      } finally {
        if (previewDir !== undefined) {
          try {
            await rm(previewDir, { recursive: true, force: true });
          } catch {
            // Best effort cleanup of the managed preview directory.
          }
        }
      }
    },
  };

  return [renderTool] as unknown as ToolDefinition[];
}

export function registerRenderTools(pi: ExtensionAPI, deps: RenderToolsDeps): void {
  for (const definition of createRenderToolDefinitions(deps)) {
    pi.registerTool(definition);
  }
}
