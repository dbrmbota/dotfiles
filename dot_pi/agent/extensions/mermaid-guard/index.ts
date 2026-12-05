import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type DryRunEditFn, dryRunPiEdit } from "./edit-dry-run.ts";
import { classifyPath, type DiagramBlock, diffDiagrams, extractDiagrams, type FileMode } from "./extract.ts";
import { createWorkerValidator, type MermaidValidator } from "./validator.ts";

export interface MermaidGuardDeps {
	validator: MermaidValidator;
	dryRunEdit: DryRunEditFn;
	readFile: (absolutePath: string) => Promise<string | undefined>;
	home: string;
}

export interface ValidationIssue {
	index: number;
	startLine: number;
	kind: "syntax" | "unclosed";
	message: string;
}

type Subcommand = "on" | "off" | "status";

interface PendingChange {
	filePath: string;
	mode: FileMode;
	pre: string;
	post: string;
}

type ChangeLookup =
	| { status: "change"; change: PendingChange }
	| { status: "skip" }
	| { status: "unavailable"; reason: string };

interface CollectResult {
	issues: ValidationIssue[];
	unavailableReason?: string;
}

const COMMAND_NAME = "mermaid-guard";
const SUBCOMMANDS: Subcommand[] = ["on", "off", "status"];
const MAX_ERROR_LINES = 10;
const MAX_ERROR_CHARS = 600;

export function resolveWritePath(rawPath: string, cwd: string, home: string): string {
	const path = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
	if (path === "~") return home;
	if (path.startsWith("~/")) return resolve(home, path.slice(2));
	return resolve(cwd, path);
}

export function formatBlockReason(toolName: "write" | "edit", filePath: string, issues: readonly ValidationIssue[]): string {
	const header = `mermaid-guard: ${issues.length} invalid Mermaid diagram(s) in ${filePath}; ${toolName} blocked. Fix the diagram(s) and retry.`;
	return [header, ...issues.map(formatIssue)].join("\n");
}

export function registerMermaidGuard(pi: ExtensionAPI, deps: Partial<MermaidGuardDeps> = {}): void {
	const resolved: MermaidGuardDeps = {
		validator: deps.validator ?? createWorkerValidator(),
		dryRunEdit: deps.dryRunEdit ?? dryRunPiEdit,
		readFile: deps.readFile ?? readFileOrUndefined,
		home: deps.home ?? homedir(),
	};
	let enabled = true;
	let warned = false;

	const warnUnavailable = (ctx: ExtensionContext, reason: string): void => {
		if (!ctx.hasUI || warned) return;
		warned = true;
		ctx.ui.notify(
			`mermaid-guard: Mermaid diagrams are NOT being checked (${reason}). Run \`npm ci --omit=dev --ignore-scripts\` in ~/.pi/agent/extensions/mermaid-guard.`,
			"warning",
		);
	};

	pi.on("session_start", () => {
		enabled = true;
		warned = false;
	});

	pi.on("session_shutdown", async () => {
		await resolved.validator.dispose();
	});

	pi.registerCommand(COMMAND_NAME, {
		description: "Turn the Mermaid guard on or off for this session, or show its status",
		getArgumentCompletions: (prefix: string) => {
			const items = SUBCOMMANDS.filter((name) => name.startsWith(prefix)).map((name) => ({
				value: name,
				label: name,
			}));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const subcommand = parseSubcommand(args);
			if (subcommand === undefined) {
				ctx.ui.notify(`mermaid-guard: unknown subcommand "${args.trim()}". Use on, off, or status.`, "warning");
				return;
			}
			if (subcommand === "off") {
				enabled = false;
				ctx.ui.notify("mermaid-guard: disabled for this session.", "info");
				return;
			}
			if (subcommand === "on") {
				enabled = true;
				ctx.ui.notify("mermaid-guard: enabled for this session.", "info");
				return;
			}
			ctx.ui.notify(`mermaid-guard: ${enabled ? "enabled" : "disabled"}.`, "info");
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!enabled || (event.toolName !== "write" && event.toolName !== "edit")) return undefined;
		const lookup = await lookupChange(event.toolName, event.input, ctx.cwd, resolved);
		if (lookup.status === "skip") return undefined;
		if (lookup.status === "unavailable") {
			warnUnavailable(ctx, lookup.reason);
			return undefined;
		}
		const { issues, unavailableReason } = await collectIssues(lookup.change, resolved.validator);
		if (unavailableReason !== undefined) warnUnavailable(ctx, unavailableReason);
		if (issues.length === 0) return undefined;
		return { block: true, reason: formatBlockReason(event.toolName, lookup.change.filePath, issues) };
	});
}

export default function mermaidGuardExtension(pi: ExtensionAPI): void {
	registerMermaidGuard(pi);
}

async function readFileOrUndefined(absolutePath: string): Promise<string | undefined> {
	try {
		return await readFile(absolutePath, "utf8");
	} catch {
		return undefined;
	}
}

function parseSubcommand(args: string): Subcommand | undefined {
	const word = args.trim();
	if (word === "") return "status";
	return SUBCOMMANDS.find((name) => name === word);
}

function stringField(input: unknown, key: string): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const value: unknown = Reflect.get(input, key);
	return typeof value === "string" ? value : undefined;
}

async function lookupChange(
	toolName: "write" | "edit",
	input: unknown,
	cwd: string,
	deps: MermaidGuardDeps,
): Promise<ChangeLookup> {
	const rawPath = stringField(input, "path");
	if (rawPath === undefined) return { status: "skip" };
	const mode = classifyPath(rawPath);
	if (mode === undefined) return { status: "skip" };
	const filePath = resolveWritePath(rawPath, cwd, deps.home);
	if (toolName === "write") {
		const post = stringField(input, "content");
		if (post === undefined) return { status: "skip" };
		const pre = (await deps.readFile(filePath)) ?? "";
		return { status: "change", change: { filePath, mode, pre, post } };
	}
	const result = await deps.dryRunEdit(cwd, input);
	if (result.status === "edit_failed") return { status: "skip" };
	if (result.status === "unavailable") return { status: "unavailable", reason: result.reason };
	return {
		status: "change",
		change: { filePath, mode, pre: result.preContent, post: result.postContent },
	};
}

async function collectIssues(change: PendingChange, validator: MermaidValidator): Promise<CollectResult> {
	const issues: ValidationIssue[] = [];
	const blocks = diffDiagrams(extractDiagrams(change.mode, change.pre), extractDiagrams(change.mode, change.post));
	for (const block of blocks) {
		if (block.unclosed) {
			issues.push(unclosedIssue(block));
			continue;
		}
		const result = await validator.validate(block.body);
		if (result.status === "unavailable") return { issues, unavailableReason: result.reason };
		if (result.status === "invalid") issues.push(syntaxIssue(block, result.message));
	}
	return { issues };
}

function unclosedIssue(block: DiagramBlock): ValidationIssue {
	return {
		index: block.index,
		startLine: block.startLine,
		kind: "unclosed",
		message: "Mermaid fence is not closed before EOF or blockquote exit.",
	};
}

function syntaxIssue(block: DiagramBlock, message: string): ValidationIssue {
	return { index: block.index, startLine: block.startLine, kind: "syntax", message: truncateMessage(message) };
}

function truncateMessage(message: string): string {
	const lines = message.trim().split("\n");
	let text = lines.slice(0, MAX_ERROR_LINES).join("\n");
	let cut = lines.length > MAX_ERROR_LINES;
	if (text.length > MAX_ERROR_CHARS) {
		text = text.slice(0, MAX_ERROR_CHARS);
		cut = true;
	}
	return cut ? `${text}...` : text;
}

function formatIssue(issue: ValidationIssue): string {
	return `- diagram ${issue.index} (line ${issue.startLine}) ${issue.kind}: ${issue.message.replaceAll("\n", "\n  ")}`;
}
