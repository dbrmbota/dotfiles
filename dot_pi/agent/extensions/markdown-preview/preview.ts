/**
 * markdown-preview — pi-free preview target resolution and Rex argv.
 *
 * Validates a markdown path and opens it through `rex api call` using an
 * injected exec function. `index.ts` wires this to the pi tool and command.
 */

import { statSync } from "node:fs";
import { basename, resolve } from "node:path";

export type PreviewExecFn = (
	command: string,
	args: string[],
	options: { timeout: number },
) => Promise<{ code: number; stderr: string }>;

export type PreviewStatFn = (filePath: string) => { isFile(): boolean };

export type PreviewResult = { ok: true; path: string } | { ok: false; error: string };

export const MARKDOWN_PREVIEW_PROBE_EVENT = "markdown-preview:probe";
export const MARKDOWN_PREVIEW_OPEN_EVENT = "markdown-preview:open";

export interface PreviewProbeRequest {
	available: boolean;
}

export interface PreviewOpenRequest {
	path: string;
	cwd?: string;
	handled: boolean;
	resolve: (result: PreviewResult) => void;
}

const MARKDOWN_EXTENSION_RE = /\.(md|markdown|mdx)$/i;
const REX_TIMEOUT_MS = 5000;

export function resolveMarkdownPath(rawPath: string, cwd: string, homeDir: string): string {
	const trimmed = rawPath.trim();
	const expanded = trimmed === "~" || trimmed.startsWith("~/") ? homeDir + trimmed.slice(1) : trimmed;
	return resolve(cwd, expanded);
}

export function validatePreviewTarget(resolvedPath: string, statFn: PreviewStatFn): PreviewResult {
	if (!MARKDOWN_EXTENSION_RE.test(resolvedPath)) {
		return { ok: false, error: `not a markdown file: ${resolvedPath}` };
	}
	let isFile: boolean;
	try {
		isFile = statFn(resolvedPath).isFile();
	} catch {
		return { ok: false, error: `file not found: ${resolvedPath}` };
	}
	if (!isFile) return { ok: false, error: `not a regular file: ${resolvedPath}` };
	return { ok: true, path: resolvedPath };
}

export function buildRexPreviewArgs(block: string, filePath: string): string[] {
	const payload = {
		bounds: [0.05, 0.075, 0.9, 0.85],
		focus: true,
		layout: {
			block: {
				flavor: "com.superlogical.terminal.shell",
				label: basename(filePath),
				options: { command: ["mdd", "--", filePath] },
			},
		},
	};
	return ["api", "call", "-s", block, "session.new_layer", JSON.stringify(payload)];
}

/** Never throws: every failure is returned as `{ ok: false, error }`. */
export async function openMarkdownPreview(opts: {
	rawPath: string;
	cwd: string;
	homeDir: string;
	block: string | undefined;
	exec: PreviewExecFn;
	stat?: PreviewStatFn;
}): Promise<PreviewResult> {
	if (!opts.block) {
		return { ok: false, error: "REX_BLOCK is not set: markdown preview needs a Rex terminal" };
	}
	const resolved = resolveMarkdownPath(opts.rawPath, opts.cwd, opts.homeDir);
	const target = validatePreviewTarget(resolved, opts.stat ?? ((filePath) => statSync(filePath)));
	if (!target.ok) return target;
	let result: { code: number; stderr: string };
	try {
		result = await opts.exec("rex", buildRexPreviewArgs(opts.block, resolved), { timeout: REX_TIMEOUT_MS });
	} catch {
		return { ok: false, error: "rex not found" };
	}
	if (result.code !== 0) {
		return { ok: false, error: result.stderr.trim() || "rex floating window failed" };
	}
	return { ok: true, path: resolved };
}

function isProbeRequest(data: unknown): data is PreviewProbeRequest {
	return (
		data !== null &&
		typeof data === "object" &&
		!Array.isArray(data) &&
		typeof (data as { available?: unknown }).available === "boolean"
	);
}

function isOpenRequest(data: unknown): data is PreviewOpenRequest {
	if (data === null || typeof data !== "object" || Array.isArray(data)) return false;
	const candidate = data as Record<string, unknown>;
	return (
		typeof candidate.path === "string" &&
		(candidate.cwd === undefined || typeof candidate.cwd === "string") &&
		typeof candidate.handled === "boolean" &&
		typeof candidate.resolve === "function"
	);
}

export function handlePreviewProbe(data: unknown, canPreview: () => boolean): void {
	if (!isProbeRequest(data)) return;
	data.available = data.available || canPreview();
}

export function handlePreviewOpen(
	data: unknown,
	open: (rawPath: string, cwd?: string) => Promise<PreviewResult>,
): void {
	if (!isOpenRequest(data) || data.handled) return;
	// Claim synchronously before awaiting so EventBus callers detect an active handler immediately.
	data.handled = true;
	try {
		open(data.path, data.cwd).then(
			(result) => data.resolve(result),
			(err) => data.resolve({ ok: false, error: err instanceof Error ? err.message : String(err) }),
		);
	} catch (err) {
		data.resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
	}
}
