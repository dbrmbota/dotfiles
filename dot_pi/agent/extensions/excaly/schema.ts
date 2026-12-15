import { readFile } from "node:fs/promises";

export const SCHEMA_NAMES = [
  "verify",
  "inspect",
  "render",
  "notes-list",
  "review-wait",
] as const;

export type SchemaName = (typeof SCHEMA_NAMES)[number];

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Viewport {
  x: number;
  y: number;
  width: number;
  height: number;
  zoom: number;
}

export interface NoteTarget {
  id: string;
  type: string;
  label?: string;
  containerId?: string;
}

export interface StoredNote {
  id: string;
  elementIds: string[];
  body: string;
  createdAt: string;
}

export interface InspectNote extends StoredNote {
  targets: NoteTarget[];
  unresolvedIds?: string[];
  excludedIds?: string[];
}

export interface InspectCounts {
  frames: number;
  nodes: number;
  edges: number;
  freehand: number;
}

export interface InspectFrame {
  id: string;
  type: string;
  name?: string;
  bounds: Bounds;
  frameId?: string;
  groupIds?: string[];
}

export interface InspectNode {
  id: string;
  type: string;
  label?: string;
  bounds: Bounds;
  frameId?: string;
  groupIds?: string[];
  fileId?: string;
  link?: string;
}

export interface InspectEdge {
  id: string;
  type: string;
  label?: string;
  bounds: Bounds;
  from?: string;
  to?: string;
  startArrowhead?: string;
  endArrowhead?: string;
  frameId?: string;
  groupIds?: string[];
  link?: string;
}

export interface NearbyTarget {
  id: string;
  distance: number;
}

export interface InspectFreehand {
  id: string;
  bounds: Bounds;
  strokeColor?: string;
  frameId?: string;
  groupIds?: string[];
  isLoop?: boolean;
  overlaps: string[];
  nearby: NearbyTarget[];
}

export interface InspectSelection {
  selectedElementIds: string[];
  unresolvedIds: string[];
  viewport: Viewport | null;
}

interface InspectOutputBase {
  notice: string;
  file: string;
  frameFilter?: string;
  bounds: Bounds | null;
  counts: InspectCounts;
  selection?: InspectSelection;
  frames: InspectFrame[];
  nodes: InspectNode[];
  edges: InspectEdge[];
  freehand: InspectFreehand[];
}

export type InspectOutput =
  | (InspectOutputBase & { notes: InspectNote[]; notesError?: undefined })
  | (InspectOutputBase & { notesError: string; notes?: undefined });

export interface VerifyDiagnostic {
  severity: "error" | "warning";
  rule:
    | "invalid-json"
    | "invalid-elements"
    | "invalid-element"
    | "invalid-id"
    | "duplicate-id"
    | "invalid-geometry"
    | "invalid-fractional-index"
    | "unordered-fractional-index";
  elementIds: string[];
  message: string;
  hint: string;
}

export interface VerifyOutput {
  diagnostics: VerifyDiagnostic[];
}

export interface RenderOutput {
  path: string;
  format: "png" | "svg";
  width: number;
  height: number;
}

export interface NotesListOutput {
  notice: string;
  file: string;
  notes: StoredNote[];
}

export interface ReviewWaitOutput {
  notice: string;
  file: string;
  verdict: "approved" | "approved_with_notes" | "changes_requested";
  globalNote: string;
  revision: number;
  notes: StoredNote[];
  elements: NoteTarget[];
  unresolvedIds: string[];
  contextError?: string;
}

export interface SchemaOutputMap {
  verify: VerifyOutput;
  inspect: InspectOutput;
  render: RenderOutput;
  "notes-list": NotesListOutput;
  "review-wait": ReviewWaitOutput;
}

export type SchemaValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; kind: "schema" | "validator-unavailable"; error: string };

export type OutputValidator = <K extends SchemaName>(
  name: K,
  value: unknown,
) => Promise<SchemaValidationResult<SchemaOutputMap[K]>>;

interface CompiledValidator {
  (value: unknown): boolean;
  errors?: Array<{ instancePath?: string; message?: string }> | null;
}

interface AjvInstance {
  compile(schema: unknown): CompiledValidator;
}

type AjvConstructor = new (options?: Record<string, unknown>) => AjvInstance;

let compiledPromise: Promise<Map<SchemaName, CompiledValidator>> | undefined;

function schemaUrl(name: SchemaName): URL {
  return new URL(`../../skills/excaly/references/${name}.schema.json`, import.meta.url);
}

async function compileSchemas(): Promise<Map<SchemaName, CompiledValidator>> {
  if (compiledPromise) return compiledPromise;
  compiledPromise = (async () => {
    const module = await import("ajv/dist/2020.js");
    const runtime = module as unknown as { default?: unknown; Ajv2020?: unknown };
    const constructor = runtime.default ?? runtime.Ajv2020;
    if (typeof constructor !== "function") {
      throw new Error("Ajv 2020 constructor not found");
    }
    const ajv = new (constructor as AjvConstructor)({ allErrors: false, strict: true });
    const compiled = new Map<SchemaName, CompiledValidator>();
    for (const name of SCHEMA_NAMES) {
      const raw = await readFile(schemaUrl(name), "utf8");
      compiled.set(name, ajv.compile(JSON.parse(raw)));
    }
    return compiled;
  })().catch((error) => {
    compiledPromise = undefined;
    throw error;
  });
  return compiledPromise;
}

export const validateSchemaOutput: OutputValidator = async (name, value) => {
  try {
    const validators = await compileSchemas();
    const validate = validators.get(name);
    if (!validate) {
      return { ok: false, kind: "validator-unavailable", error: `no schema validator compiled for ${name}` };
    }
    if (validate(value)) {
      return { ok: true, value: value as SchemaOutputMap[typeof name] };
    }
    const issue = validate.errors?.[0];
    const location = issue?.instancePath && issue.instancePath.length > 0 ? issue.instancePath : "/";
    return {
      ok: false,
      kind: "schema",
      error: `${name} output failed schema validation at ${location}: ${issue?.message ?? "schema mismatch"}`,
    };
  } catch (error) {
    return {
      ok: false,
      kind: "validator-unavailable",
      error: `schema validator unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};
