import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { redactAuthenticatedUrls, type ExcalyAdapter } from "./cli.ts";
import { resolveScenePath } from "./path.ts";
import type {
  Bounds,
  InspectCounts,
  InspectEdge,
  InspectFrame,
  InspectFreehand,
  InspectNote,
  InspectNode,
  InspectOutput,
  InspectSelection,
  NotesListOutput,
  NoteTarget,
  StoredNote,
  VerifyDiagnostic,
} from "./schema.ts";

export const QUERY_TOOL_NAMES = ["excaly_verify", "excaly_inspect", "excaly_notes_list"] as const;
export const MAX_CONTENT_LINES = 80;
export const MAX_CONTENT_CHARS = 12_000;

export interface QueryToolsDeps {
  adapter: Pick<ExcalyAdapter, "verifyFile" | "verifyStdin" | "inspect" | "notesList">;
}

export interface ToolError {
  kind: string;
  message: string;
}

export interface VerifyToolResult {
  ok: boolean;
  source?: "path" | "stdin";
  path?: string;
  diagnostics: VerifyDiagnostic[];
  exitCode?: number;
  stderr?: string;
  error?: ToolError;
}

export interface InspectToolResult {
  ok: boolean;
  path: string;
  notice?: string;
  file?: string;
  frameFilter?: string;
  bounds?: Bounds | null;
  counts?: InspectCounts;
  selection?: InspectSelection;
  frames?: InspectFrame[];
  nodes?: InspectNode[];
  edges?: InspectEdge[];
  freehand?: InspectFreehand[];
  notes?: InspectNote[];
  notesError?: string;
  stderr?: string;
  error?: ToolError;
}

export interface NotesListToolResult {
  ok: boolean;
  path: string;
  notice?: string;
  file?: string;
  notes?: StoredNote[];
  stderr?: string;
  error?: ToolError;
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

const DIAGNOSTIC_SCHEMA = {
  type: "object",
  required: ["severity", "rule", "elementIds", "message", "hint"],
  properties: {
    severity: { type: "string", enum: ["error", "warning"] },
    rule: {
      type: "string",
      enum: [
        "invalid-json",
        "invalid-elements",
        "invalid-element",
        "invalid-id",
        "duplicate-id",
        "invalid-geometry",
        "invalid-fractional-index",
        "unordered-fractional-index",
      ],
    },
    elementIds: { type: "array", items: { type: "string" } },
    message: { type: "string" },
    hint: { type: "string" },
  },
} as const;

const VERIFY_INPUT_SCHEMA = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Path to an .excalidraw scene to verify on disk",
    },
    scene: {
      type: "string",
      description: "Complete scene JSON to verify through stdin instead of a file path",
    },
  },
} as const;

const INSPECT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Path to the saved .excalidraw scene to inspect",
    },
    selected: {
      type: "boolean",
      description: "Include the live browser selection from an active Excaly session",
    },
    frame: {
      type: "string",
      description: "Frame ID or case-insensitive frame name to focus",
    },
  },
  required: ["path"],
} as const;

const NOTES_LIST_INPUT_SCHEMA = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Path to the saved .excalidraw scene whose default notes sidecar to list",
    },
  },
  required: ["path"],
} as const;

const BOUNDS_SCHEMA = {
  type: "object",
  required: ["x", "y", "width", "height"],
  properties: {
    x: { type: "number" },
    y: { type: "number" },
    width: { type: "number" },
    height: { type: "number" },
  },
} as const;

const VIEWPORT_SCHEMA = {
  type: "object",
  required: ["x", "y", "width", "height", "zoom"],
  properties: {
    x: { type: "number" },
    y: { type: "number" },
    width: { type: "number" },
    height: { type: "number" },
    zoom: { type: "number" },
  },
} as const;

const COUNTS_SCHEMA = {
  type: "object",
  required: ["frames", "nodes", "edges", "freehand"],
  properties: {
    frames: { type: "number" },
    nodes: { type: "number" },
    edges: { type: "number" },
    freehand: { type: "number" },
  },
} as const;

const SELECTION_SCHEMA = {
  type: "object",
  required: ["selectedElementIds", "unresolvedIds", "viewport"],
  properties: {
    selectedElementIds: { type: "array", items: { type: "string" } },
    unresolvedIds: { type: "array", items: { type: "string" } },
    viewport: { anyOf: [VIEWPORT_SCHEMA, { type: "null" }] },
  },
} as const;

const FRAME_SCHEMA = {
  type: "object",
  required: ["id", "type", "bounds"],
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    name: { type: "string" },
    bounds: BOUNDS_SCHEMA,
    frameId: { type: "string" },
    groupIds: { type: "array", items: { type: "string" } },
  },
} as const;

const NODE_SCHEMA = {
  type: "object",
  required: ["id", "type", "bounds"],
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    label: { type: "string" },
    bounds: BOUNDS_SCHEMA,
    frameId: { type: "string" },
    groupIds: { type: "array", items: { type: "string" } },
    fileId: { type: "string" },
    link: { type: "string" },
  },
} as const;

const EDGE_SCHEMA = {
  type: "object",
  required: ["id", "type", "bounds"],
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    label: { type: "string" },
    bounds: BOUNDS_SCHEMA,
    from: { type: "string" },
    to: { type: "string" },
    startArrowhead: { type: "string" },
    endArrowhead: { type: "string" },
    frameId: { type: "string" },
    groupIds: { type: "array", items: { type: "string" } },
    link: { type: "string" },
  },
} as const;

const NEARBY_TARGET_SCHEMA = {
  type: "object",
  required: ["id", "distance"],
  properties: {
    id: { type: "string" },
    distance: { type: "number" },
  },
} as const;

const FREEHAND_SCHEMA = {
  type: "object",
  required: ["id", "bounds", "overlaps", "nearby"],
  properties: {
    id: { type: "string" },
    bounds: BOUNDS_SCHEMA,
    strokeColor: { type: "string" },
    frameId: { type: "string" },
    groupIds: { type: "array", items: { type: "string" } },
    isLoop: { type: "boolean" },
    overlaps: { type: "array", items: { type: "string" } },
    nearby: { type: "array", items: NEARBY_TARGET_SCHEMA },
  },
} as const;

const TARGET_SCHEMA = {
  type: "object",
  required: ["id", "type"],
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    label: { type: "string" },
    containerId: { type: "string" },
  },
} as const;

const STORED_NOTE_SCHEMA = {
  type: "object",
  required: ["id", "elementIds", "body", "createdAt"],
  properties: {
    id: { type: "string" },
    elementIds: { type: "array", items: { type: "string" } },
    body: { type: "string" },
    createdAt: { type: "string" },
  },
} as const;

const INSPECT_NOTE_SCHEMA = {
  type: "object",
  required: ["id", "elementIds", "body", "createdAt", "targets"],
  properties: {
    ...STORED_NOTE_SCHEMA.properties,
    targets: { type: "array", items: TARGET_SCHEMA },
    unresolvedIds: { type: "array", items: { type: "string" } },
    excludedIds: { type: "array", items: { type: "string" } },
  },
} as const;

const VERIFY_OUTPUT_SCHEMA = {
  type: "object",
  required: ["ok", "diagnostics"],
  properties: {
    ok: { type: "boolean" },
    source: { type: "string", enum: ["path", "stdin"] },
    path: { type: "string" },
    diagnostics: { type: "array", items: DIAGNOSTIC_SCHEMA },
    exitCode: { type: "number" },
    stderr: { type: "string" },
    error: ERROR_SCHEMA,
  },
} as const;

const INSPECT_OUTPUT_SCHEMA = {
  type: "object",
  required: ["ok", "path"],
  properties: {
    ok: { type: "boolean" },
    path: { type: "string" },
    notice: { type: "string" },
    file: { type: "string" },
    frameFilter: { type: "string" },
    bounds: { anyOf: [BOUNDS_SCHEMA, { type: "null" }] },
    counts: COUNTS_SCHEMA,
    selection: SELECTION_SCHEMA,
    frames: { type: "array", items: FRAME_SCHEMA },
    nodes: { type: "array", items: NODE_SCHEMA },
    edges: { type: "array", items: EDGE_SCHEMA },
    freehand: { type: "array", items: FREEHAND_SCHEMA },
    notes: { type: "array", items: INSPECT_NOTE_SCHEMA },
    notesError: { type: "string" },
    stderr: { type: "string" },
    error: ERROR_SCHEMA,
  },
} as const;

const NOTES_LIST_OUTPUT_SCHEMA = {
  type: "object",
  required: ["ok", "path"],
  properties: {
    ok: { type: "boolean" },
    path: { type: "string" },
    notice: { type: "string" },
    file: { type: "string" },
    notes: { type: "array", items: STORED_NOTE_SCHEMA },
    stderr: { type: "string" },
    error: ERROR_SCHEMA,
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cleanError(error: unknown): ToolError {
  return { kind: "unexpected", message: redactAuthenticatedUrls(errorMessage(error)) };
}

function clipLine(value: string, max = 600): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, Math.max(0, max - 3))}...`;
}

function quotedList(values: readonly string[]): string {
  return values.length === 0 ? "[]" : `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

function formatBounds(bounds: Bounds | null | undefined): string {
  if (bounds === undefined) return "unknown";
  if (bounds === null) return "none";
  return `x=${bounds.x} y=${bounds.y} w=${bounds.width} h=${bounds.height}`;
}

function formatSelection(selection: InspectSelection): string {
  const viewport =
    selection.viewport === null
      ? "none"
      : `x=${selection.viewport.x} y=${selection.viewport.y} w=${selection.viewport.width} h=${selection.viewport.height} zoom=${selection.viewport.zoom}`;
  return `selection selected=${quotedList(selection.selectedElementIds)} unresolved=${quotedList(selection.unresolvedIds)} viewport=${viewport}`;
}

function formatNote(note: StoredNote | InspectNote): string {
  const targetIds =
    "targets" in note && Array.isArray(note.targets)
      ? note.targets.map((target) => target.id)
      : note.elementIds;
  const unresolved =
    "unresolvedIds" in note && note.unresolvedIds !== undefined && note.unresolvedIds.length > 0
      ? ` unresolved=${quotedList(note.unresolvedIds)}`
      : "";
  return `- ${JSON.stringify(note.id)} targets=${quotedList(targetIds)} createdAt=${JSON.stringify(note.createdAt)} body=${clipLine(JSON.stringify(note.body), 500)}${unresolved}`;
}

function boundLines(lines: string[], omittedUnit: string): string {
  const kept: string[] = [];
  let used = 0;
  let omitted = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const extra = (kept.length === 0 ? 0 : 1) + line.length;
    if (kept.length >= MAX_CONTENT_LINES || used + extra > MAX_CONTENT_CHARS - 256) {
      omitted = lines.length - i;
      break;
    }
    kept.push(line);
    used += extra;
  }
  if (omitted === 0) return kept.join("\n");
  if (kept.length >= MAX_CONTENT_LINES) {
    kept.pop();
    omitted += 1;
  }
  const suffix = `... (${omitted} more ${omittedUnit} omitted; structuredContent contains the full validated result)`;
  let text = kept.join("\n");
  const separator = text.length > 0 ? "\n" : "";
  const allowed = Math.max(0, MAX_CONTENT_CHARS - separator.length - suffix.length);
  if (text.length > allowed) text = text.slice(0, allowed);
  return `${text}${text.length > 0 ? "\n" : ""}${suffix}`;
}

function verifyContent(result: VerifyToolResult): string {
  if (!result.ok) {
    return clipLine(`Verify failed: ${result.error?.message ?? "unknown error"}`, 4000);
  }
  const label = result.source === "path" ? (result.path ?? "file") : "stdin scene";
  const errors = result.diagnostics.filter((diagnostic) => diagnostic.severity === "error").length;
  const warnings = result.diagnostics.filter((diagnostic) => diagnostic.severity === "warning").length;
  const lines: string[] = [
    result.diagnostics.length === 0
      ? `Verified ${label}: no diagnostics.`
      : `Verified ${label}: ${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}.`,
  ];
  if (result.stderr !== undefined) lines.push(`CLI warning: ${clipLine(result.stderr, 500)}`);
  for (const diagnostic of result.diagnostics) {
    const ids = diagnostic.elementIds.length === 0 ? "" : ` [${diagnostic.elementIds.map((id) => clipLine(id, 80)).join(", ")}]`;
    const message = clipLine(diagnostic.message, 500);
    const hint = clipLine(diagnostic.hint, 400);
    lines.push(
      `- ${diagnostic.severity} ${diagnostic.rule}${ids}: ${message}${hint === "" ? "" : ` Hint: ${hint}`}`,
    );
  }
  return boundLines(lines, "diagnostic lines");
}

function inspectContent(result: InspectToolResult): string {
  if (!result.ok) {
    return clipLine(`Inspect failed for ${result.path}: ${result.error?.message ?? "unknown error"}`, 4000);
  }
  const lines: string[] = [];
  lines.push(clipLine(result.notice ?? "Excaly inspect notice missing.", 1000));
  const frame = result.frameFilter === undefined ? "" : `; frame=${clipLine(result.frameFilter, 200)}`;
  lines.push(
    `Inspected ${clipLine(result.file ?? result.path, 500)}${frame}; counts frames=${result.counts?.frames ?? 0} nodes=${result.counts?.nodes ?? 0} edges=${result.counts?.edges ?? 0} freehand=${result.counts?.freehand ?? 0}; bounds ${formatBounds(result.bounds)}.`,
  );
  if (result.stderr !== undefined) lines.push(`CLI warning: ${clipLine(result.stderr, 500)}`);
  if (result.selection !== undefined) lines.push(formatSelection(result.selection));
  if (result.notesError !== undefined) {
    lines.push(`Notes error: ${clipLine(result.notesError, 700)}`);
  } else {
    const notes = result.notes ?? [];
    lines.push(`Notes (${notes.length}):`);
    if (notes.length === 0) lines.push("(none)");
    for (const note of notes) lines.push(formatNote(note));
  }
  const lists: Array<[string, string[]]> = [
    [
      "Frames",
      (result.frames ?? []).map((frame) => {
        const name = frame.name === undefined ? "" : ` name=${JSON.stringify(clipLine(frame.name, 120))}`;
        return `- ${JSON.stringify(frame.id)} type=${JSON.stringify(frame.type)}${name} bounds=${formatBounds(frame.bounds)}`;
      }),
    ],
    [
      "Nodes",
      (result.nodes ?? []).map((node) => {
        const label = node.label === undefined ? "" : ` label=${JSON.stringify(clipLine(node.label, 160))}`;
        return `- ${JSON.stringify(node.id)} type=${JSON.stringify(node.type)}${label} bounds=${formatBounds(node.bounds)}`;
      }),
    ],
    [
      "Edges",
      (result.edges ?? []).map((edge) => {
        const label = edge.label === undefined ? "" : ` label=${JSON.stringify(clipLine(edge.label, 160))}`;
        const fromTo =
          edge.from !== undefined || edge.to !== undefined
            ? ` from=${JSON.stringify(edge.from ?? "")} to=${JSON.stringify(edge.to ?? "")}`
            : "";
        return `- ${JSON.stringify(edge.id)} type=${JSON.stringify(edge.type)}${label}${fromTo} bounds=${formatBounds(edge.bounds)}`;
      }),
    ],
    [
      "Freehand",
      (result.freehand ?? []).map((item) => {
        const overlaps = item.overlaps.length === 0 ? "" : ` overlaps=${quotedList(item.overlaps)}`;
        return `- ${JSON.stringify(item.id)} bounds=${formatBounds(item.bounds)} nearby=${item.nearby.length}${overlaps}`;
      }),
    ],
  ];
  for (const [title, items] of lists) {
    lines.push(`${title} (${items.length}):`);
    if (items.length === 0) lines.push("(none)");
    else lines.push(...items);
  }
  return boundLines(lines, "inspect lines");
}

function notesListContent(result: NotesListToolResult): string {
  if (!result.ok) {
    return clipLine(`Notes list failed for ${result.path}: ${result.error?.message ?? "unknown error"}`, 4000);
  }
  const lines: string[] = [];
  lines.push(clipLine(result.notice ?? "Excaly notes notice missing.", 1000));
  const notes = result.notes ?? [];
  lines.push(`File: ${clipLine(result.file ?? result.path, 500)}; notes: ${notes.length}.`);
  if (result.stderr !== undefined) lines.push(`CLI warning: ${clipLine(result.stderr, 500)}`);
  if (notes.length === 0) lines.push("(none)");
  else for (const note of notes) lines.push(formatNote(note));
  return boundLines(lines, "note lines");
}

function verifyPathError(rawPath: string, message: string): VerifyToolResult {
  return {
    ok: false,
    source: "path",
    path: redactAuthenticatedUrls(rawPath),
    diagnostics: [],
    error: { kind: "path", message: redactAuthenticatedUrls(message) },
  };
}

function verifyInputError(message: string): VerifyToolResult {
  return {
    ok: false,
    diagnostics: [],
    error: { kind: "invocation", message: redactAuthenticatedUrls(message) },
  };
}

function inspectPathError(rawPath: string, message: string): InspectToolResult {
  return {
    ok: false,
    path: redactAuthenticatedUrls(rawPath),
    error: { kind: "path", message: redactAuthenticatedUrls(message) },
  };
}

function notesPathError(rawPath: string, message: string): NotesListToolResult {
  return {
    ok: false,
    path: redactAuthenticatedUrls(rawPath),
    error: { kind: "path", message: redactAuthenticatedUrls(message) },
  };
}

export function createQueryToolDefinitions(deps: QueryToolsDeps): ToolDefinition[] {
  const { adapter } = deps;

  const verifyTool = {
    name: "excaly_verify",
    label: "Verify Excaly Scene",
    description:
      "Verify an .excalidraw scene from a file path or complete scene JSON via stdin. Returns structured diagnostics for CLI exit 0 or 1; invocation and read errors are tool errors. Works in all modes.",
    parameters: VERIFY_INPUT_SCHEMA,
    outputSchema: VERIFY_OUTPUT_SCHEMA,
    namespace: EXCALY_NAMESPACE,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    executionMode: "sequential" as const,
    async execute(_toolCallId: string, params: { path?: string; scene?: string }, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) {
      const hasPath = params?.path !== undefined;
      const hasScene = params?.scene !== undefined;
      if (hasPath && typeof params.path !== "string") {
        const result = verifyInputError("path must be a string");
        return toolResult(verifyContent(result), result, true);
      }
      if (hasScene && typeof params.scene !== "string") {
        const result = verifyInputError("scene must be a string");
        return toolResult(verifyContent(result), result, true);
      }
      if (hasPath === hasScene) {
        const message = "excaly_verify requires exactly one of path or scene";
        const result = verifyInputError(message);
        return toolResult(verifyContent(result), result, true);
      }

      let source: "path" | "stdin" = "stdin";
      let target: string | undefined;
      if (hasPath) {
        source = "path";
        const resolved = resolveScenePath(params.path as string, { cwd: ctx.cwd });
        if (!resolved.ok) {
          const result = verifyPathError(params.path as string, resolved.error);
          return toolResult(verifyContent(result), result, true);
        }
        target = resolved.path.canonical;
      }

      try {
        const result = hasPath
          ? await adapter.verifyFile(target as string, {
              cwd: ctx.cwd,
              ...(signal !== undefined ? { signal } : {}),
            })
          : await adapter.verifyStdin(params.scene as string, {
              cwd: ctx.cwd,
              ...(signal !== undefined ? { signal } : {}),
            });
        let structured: VerifyToolResult;
        if (result.ok) {
          structured = {
            ok: true,
            source,
            ...(target !== undefined ? { path: target } : {}),
            diagnostics: result.value.diagnostics,
            exitCode: result.exitCode,
            ...(result.stderr !== "" ? { stderr: result.stderr } : {}),
          };
          return toolResult(verifyContent(structured), structured, false);
        }
        const exitCode = result.exitCode ?? result.error.exitCode;
        structured = {
          ok: false,
          source,
          ...(target !== undefined ? { path: target } : {}),
          diagnostics: [],
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(result.stderr !== "" ? { stderr: result.stderr } : {}),
          error: { kind: result.error.kind, message: result.error.message },
        };
        return toolResult(verifyContent(structured), structured, true);
      } catch (error) {
        const structured: VerifyToolResult = {
          ok: false,
          source,
          ...(target !== undefined ? { path: target } : {}),
          diagnostics: [],
          error: cleanError(error),
        };
        return toolResult(verifyContent(structured), structured, true);
      }
    },
  };

  const inspectTool = {
    name: "excaly_inspect",
    label: "Inspect Excaly Scene",
    description:
      "Inspect a saved .excalidraw scene with an optional live browser selection or frame filter. Preserves the untrusted-content notice, semantic summary and notes or notes error. Works in all modes.",
    parameters: INSPECT_INPUT_SCHEMA,
    outputSchema: INSPECT_OUTPUT_SCHEMA,
    namespace: EXCALY_NAMESPACE,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    executionMode: "sequential" as const,
    async execute(_toolCallId: string, params: { path?: string; selected?: boolean; frame?: string }, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) {
      if (typeof params?.path !== "string") {
        const message = "excaly_inspect requires a string path";
        const result = inspectPathError("", message);
        return toolResult(inspectContent(result), result, true);
      }
      const resolved = resolveScenePath(params.path, { cwd: ctx.cwd });
      if (!resolved.ok) {
        const result = inspectPathError(params.path, resolved.error);
        return toolResult(inspectContent(result), result, true);
      }
      const canonical = resolved.path.canonical;
      try {
        const cliResult = await adapter.inspect(canonical, {
          cwd: ctx.cwd,
          ...(typeof params.selected === "boolean" ? { selected: params.selected } : {}),
          ...(typeof params.frame === "string" ? { frame: params.frame } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
        if (!cliResult.ok) {
          const structured: InspectToolResult = {
            ok: false,
            path: canonical,
            ...(cliResult.stderr !== "" ? { stderr: cliResult.stderr } : {}),
            error: { kind: cliResult.error.kind, message: cliResult.error.message },
          };
          return toolResult(inspectContent(structured), structured, true);
        }
        const value: InspectOutput = cliResult.value;
        const structured: InspectToolResult = {
          ok: true,
          path: canonical,
          ...value,
          ...(cliResult.stderr !== "" ? { stderr: cliResult.stderr } : {}),
        };
        return toolResult(inspectContent(structured), structured, false);
      } catch (error) {
        const structured: InspectToolResult = {
          ok: false,
          path: canonical,
          error: cleanError(error),
        };
        return toolResult(inspectContent(structured), structured, true);
      }
    },
  };

  const notesTool = {
    name: "excaly_notes_list",
    label: "List Excaly Notes",
    description:
      "List stored notes from the default Excaly notes sidecar for a saved .excalidraw scene, preserving the untrusted-content notice. Works in all modes.",
    parameters: NOTES_LIST_INPUT_SCHEMA,
    outputSchema: NOTES_LIST_OUTPUT_SCHEMA,
    namespace: EXCALY_NAMESPACE,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    executionMode: "sequential" as const,
    async execute(_toolCallId: string, params: { path?: string }, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) {
      if (typeof params?.path !== "string") {
        const message = "excaly_notes_list requires a string path";
        const result = notesPathError("", message);
        return toolResult(notesListContent(result), result, true);
      }
      const resolved = resolveScenePath(params.path, { cwd: ctx.cwd });
      if (!resolved.ok) {
        const result = notesPathError(params.path, resolved.error);
        return toolResult(notesListContent(result), result, true);
      }
      const canonical = resolved.path.canonical;
      try {
        const cliResult = await adapter.notesList(canonical, {
          cwd: ctx.cwd,
          ...(signal !== undefined ? { signal } : {}),
        });
        if (!cliResult.ok) {
          const structured: NotesListToolResult = {
            ok: false,
            path: canonical,
            ...(cliResult.stderr !== "" ? { stderr: cliResult.stderr } : {}),
            error: { kind: cliResult.error.kind, message: cliResult.error.message },
          };
          return toolResult(notesListContent(structured), structured, true);
        }
        const value: NotesListOutput = cliResult.value;
        const structured: NotesListToolResult = {
          ok: true,
          path: canonical,
          notice: value.notice,
          file: value.file,
          notes: value.notes,
          ...(cliResult.stderr !== "" ? { stderr: cliResult.stderr } : {}),
        };
        return toolResult(notesListContent(structured), structured, false);
      } catch (error) {
        const structured: NotesListToolResult = {
          ok: false,
          path: canonical,
          error: cleanError(error),
        };
        return toolResult(notesListContent(structured), structured, true);
      }
    },
  };

  return [verifyTool, inspectTool, notesTool] as unknown as ToolDefinition[];
}

export function registerQueryTools(pi: ExtensionAPI, deps: QueryToolsDeps): void {
  for (const definition of createQueryToolDefinitions(deps)) {
    pi.registerTool(definition);
  }
}
