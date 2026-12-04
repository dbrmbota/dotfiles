/**
 * Blocks comments that narrate code or record history. Toggle per session with `/comment-cop`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Baseline,
	type Finding,
	POLICY,
	analyze,
	buildBaseline,
	extractEditAddedLines,
	extractWriteAddedLines,
	formatFindings,
	normalizeEditInput,
	subtractBaseline,
} from "./analyze.ts";
import { worktreeFindings } from "./git.ts";

/** Injectable seams for {@link registerCommentCop}. Omitted keys use the real git and file system. */
export interface CommentCopDeps {
	/** Comment findings in the git worktree that contains `cwd`. Returns `[]` outside git. */
	worktreeFindings(cwd: string): Finding[];
	/** The text of `filePath`, or `undefined` when it cannot be read. */
	readFile(filePath: string): string | undefined;
}

type Subcommand = "on" | "off" | "status";

const COMMAND_NAME = "comment-cop";
const SUBCOMMANDS: Subcommand[] = ["on", "off", "status"];
const GUIDELINE = `Code comment policy (hook-enforced): ${POLICY}`;
const CUSTOM_MESSAGE_TYPE = "comment-cop";
const DEFAULT_DEPS: CommentCopDeps = {
	worktreeFindings,
	readFile: readFileOrUndefined,
};

/**
 * Registers the hooks and `/comment-cop` command. Analysis errors fail open, so editing is never locked out.
 *
 * @param pi - The Pi host for hooks and commands.
 * @param deps - Overrides for the worktree audit and file reads. Omitted keys use the defaults.
 */
export function registerCommentCop(pi: ExtensionAPI, deps: Partial<CommentCopDeps> = {}): void {
	const { worktreeFindings: audit, readFile } = { ...DEFAULT_DEPS, ...deps };
	let enabled = true;
	let stopHookActive = false;
	const baselines = new Map<string, Baseline>();

	function recordBaseline(ctx: ExtensionContext): void {
		const key = sessionKey(ctx);
		try {
			baselines.set(key, buildBaseline(audit(ctx.cwd)));
		} catch {
			baselines.delete(key);
		}
	}

	pi.on("session_start", (_event, ctx) => {
		enabled = true;
		stopHookActive = false;
		recordBaseline(ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		stopHookActive = false;
		if (!enabled) return undefined;
		recordBaseline(ctx);
		const guidelines = event.systemPromptOptions.promptGuidelines;
		if (!guidelines.includes(GUIDELINE)) guidelines.push(GUIDELINE);
		return undefined;
	});

	pi.on("tool_call", (event, ctx) => {
		if (!enabled) return undefined;
		let findings: Finding[];
		try {
			findings = toolCallFindings(event.toolName, event.input, ctx.cwd, readFile);
		} catch {
			return undefined;
		}
		if (findings.length === 0) return undefined;
		return { block: true, reason: formatFindings(findings) };
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (!enabled || stopHookActive) return undefined;
		const baseline = baselines.get(sessionKey(ctx));
		if (baseline === undefined) return undefined;
		let findings: Finding[];
		try {
			findings = subtractBaseline(audit(ctx.cwd), baseline);
		} catch {
			return undefined;
		}
		if (findings.length === 0) return undefined;
		stopHookActive = true;
		if (ctx.hasUI) {
			ctx.ui.notify(`comment-cop: ${findings.length} new comment finding(s); asking the agent to fix them.`, "warning");
		}
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: CUSTOM_MESSAGE_TYPE,
					content: formatFindings(findings),
					display: false,
				},
			],
			continue: true,
		};
	});

	pi.registerCommand(COMMAND_NAME, {
		description: "Turn the comment policy on or off for this session, or show its status",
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
				ctx.ui.notify(`comment-cop: unknown subcommand "${args.trim()}". Use on, off, or status.`, "warning");
				return;
			}
			if (subcommand === "off") {
				enabled = false;
				ctx.ui.notify("comment-cop: disabled for this session.", "info");
				return;
			}
			if (subcommand === "on") {
				enabled = true;
				recordBaseline(ctx);
				ctx.ui.notify("comment-cop: enabled for this session.", "info");
				return;
			}
			ctx.ui.notify(`comment-cop: ${enabled ? "enabled" : "disabled"}.`, "info");
		},
	});
}

/**
 * Pi's extension entry point. It calls {@link registerCommentCop} with the default dependencies.
 */
export default function commentCopExtension(pi: ExtensionAPI): void {
	registerCommentCop(pi);
}

function readFileOrUndefined(filePath: string): string | undefined {
	try {
		return readFileSync(filePath, "utf8");
	} catch {
		return undefined;
	}
}

function sessionKey(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId() ?? ctx.cwd;
}

function toolCallFindings(
	toolName: string,
	input: unknown,
	cwd: string,
	readFile: CommentCopDeps["readFile"],
): Finding[] {
	if (toolName === "edit") {
		const edit = normalizeEditInput(input);
		if (edit === undefined) return [];
		return analyze(extractEditAddedLines(edit.path, edit.edits));
	}
	if (toolName !== "write" || typeof input !== "object" || input === null) return [];
	const path: unknown = Reflect.get(input, "path");
	const content: unknown = Reflect.get(input, "content");
	if (typeof path !== "string" || typeof content !== "string") return [];
	const existing = readFile(resolve(cwd, path));
	return analyze(extractWriteAddedLines(path, content, existing));
}

function parseSubcommand(args: string): Subcommand | undefined {
	const word = args.trim();
	if (word === "") return "status";
	return SUBCOMMANDS.find((name) => name === word);
}
