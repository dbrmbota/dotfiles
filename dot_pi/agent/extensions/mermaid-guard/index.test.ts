import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { type MermaidGuardDeps, registerMermaidGuard } from "./index.ts";
import type { DryRunEditResult } from "./edit-dry-run.ts";
import type { DiagramValidationResult, MermaidValidator } from "./validator.ts";

type Handler = (event: any, ctx: any) => any;
interface Notice {
	message: string;
	level: string;
}

const HOME = "/Users/u";
const CWD = "/Users/u/proj";
const BROKEN_BLOCK = lines("```mermaid", "flowchart TD", "  A -->", "```");

function lines(...rows: string[]): string {
	return rows.join("\n");
}

function verdict(diagram: string): DiagramValidationResult {
	return diagram.includes("A -->")
		? { status: "invalid", message: "Parse error on line 2" }
		: { status: "valid" };
}

function setup(options: {
	verdict?: (diagram: string) => DiagramValidationResult;
	edit?: DryRunEditResult;
	files?: Record<string, string>;
} = {}) {
	const handlers: Record<string, Handler> = {};
	const commands: Record<string, any> = {};
	const validated: string[] = [];
	const reads: string[] = [];
	const shutdown = { disposed: 0 };
	const files = options.files ?? {};
	const validator: MermaidValidator = {
		validate: async (diagram) => {
			validated.push(diagram);
			return (options.verdict ?? verdict)(diagram);
		},
		dispose: async () => {
			shutdown.disposed += 1;
		},
	};
	const deps: Partial<MermaidGuardDeps> = {
		validator,
		dryRunEdit: async () => options.edit ?? { status: "edit_failed" },
		readFile: async (absolutePath) => {
			reads.push(absolutePath);
			return files[absolutePath];
		},
		home: HOME,
	};
	const pi = {
		on: (name: string, handler: Handler) => {
			handlers[name] = handler;
		},
		registerCommand: (name: string, definition: any) => {
			commands[name] = definition;
		},
	};
	registerMermaidGuard(pi as any, deps);
	return { handlers, commands, validated, reads, shutdown };
}

function makeCtx(hasUI = true, notices: Notice[] = []): Record<string, unknown> {
	return {
		cwd: CWD,
		hasUI,
		ui: {
			notify: (message: string, level: string) => {
				notices.push({ message, level });
			},
		},
	};
}

function writeEvent(path: string, content: string): Record<string, unknown> {
	return { toolName: "write", input: { path, content } };
}

function editEvent(path: string): Record<string, unknown> {
	return { toolName: "edit", input: { path, edits: [] } };
}

function issueLines(reason: string): string[] {
	return reason.split("\n").filter((line) => line.startsWith("- "));
}

describe("mermaid-guard tool_call hook", () => {
	it("ignores tool calls other than write and edit and files outside the Markdown and Mermaid set", async () => {
		const { handlers, validated } = setup();
		const bash = { toolName: "bash", input: { command: "ls" } };
		assert.equal(await handlers.tool_call!(bash, makeCtx()), undefined);
		assert.equal(await handlers.tool_call!(writeEvent("src/a.ts", BROKEN_BLOCK), makeCtx()), undefined);
		assert.deepEqual(validated, []);
	});

	it("blocks a write with every invalid and unclosed diagram in one reason without terminate", async () => {
		const { handlers, validated } = setup();
		const content = lines("# Doc", "```mermaid", "flowchart TD", "  A -->", "```", "", "```mermaid", "pie");
		const result = await handlers.tool_call!(writeEvent("/Users/u/proj/doc.md", content), makeCtx());
		assert.equal(result.block, true);
		assert.equal("terminate" in result, false);
		const issues = issueLines(result.reason);
		assert.equal(issues.length, 2, result.reason);
		assert.match(issues[0], /^- diagram 1 \(line 2\) syntax: /);
		assert.match(issues[1], /^- diagram 2 \(line 7\) unclosed: /);
		assert.deepEqual(validated, ["flowchart TD\n  A -->"]);
	});

	it("allows a write whose diagrams are all valid", async () => {
		const { handlers } = setup();
		const result = await handlers.tool_call!(writeEvent("/Users/u/proj/doc.md", "```mermaid\npie\n```"), makeCtx());
		assert.equal(result, undefined);
	});

	it("does not re-check pre-existing broken diagrams when overwriting a file", async () => {
		const files = { "/Users/u/proj/doc.md": BROKEN_BLOCK };
		const { handlers, validated } = setup({ files });
		const content = `${BROKEN_BLOCK}\n\`\`\`mermaid\npie\n\`\`\``;
		assert.equal(await handlers.tool_call!(writeEvent("/Users/u/proj/doc.md", content), makeCtx()), undefined);
		assert.deepEqual(validated, ["pie"]);
	});

	it("resolves ~ and @ paths before reading the existing file", async () => {
		const { handlers, reads } = setup();
		const content = "```mermaid\npie\n```";
		await handlers.tool_call!(writeEvent("~/notes/a.md", content), makeCtx());
		await handlers.tool_call!(writeEvent("@docs/a.md", content), makeCtx());
		assert.deepEqual(reads, ["/Users/u/notes/a.md", "/Users/u/proj/docs/a.md"]);
	});

	it("blocks an edit that breaks a valid diagram", async () => {
		const edit: DryRunEditResult = {
			status: "ok",
			preContent: lines("```mermaid", "pie", "```"),
			postContent: BROKEN_BLOCK,
		};
		const { handlers } = setup({ edit });
		const result = await handlers.tool_call!(editEvent("doc.md"), makeCtx());
		assert.equal(result.block, true);
		assert.equal("terminate" in result, false);
		assert.ok(result.reason.includes("- diagram 1 (line 1) syntax:"), result.reason);
	});

	it("allows an unrelated edit beside a pre-existing broken diagram", async () => {
		const edit: DryRunEditResult = {
			status: "ok",
			preContent: lines(BROKEN_BLOCK, "", "Old text"),
			postContent: lines(BROKEN_BLOCK, "", "New text"),
		};
		const { handlers, validated } = setup({ edit });
		assert.equal(await handlers.tool_call!(editEvent("doc.md"), makeCtx()), undefined);
		assert.deepEqual(validated, []);
	});

	it("silently allows an edit whose dry run fails", async () => {
		const { handlers } = setup({ edit: { status: "edit_failed" } });
		const notices: Notice[] = [];
		assert.equal(await handlers.tool_call!(editEvent("doc.md"), makeCtx(true, notices)), undefined);
		assert.deepEqual(notices, []);
	});

	it("blocks an unclosed fence without calling the validator", async () => {
		const { handlers, validated } = setup();
		const result = await handlers.tool_call!(writeEvent("/Users/u/proj/doc.md", "```mermaid\npie"), makeCtx());
		assert.equal(result.block, true);
		assert.ok(result.reason.includes("- diagram 1 (line 1) unclosed:"), result.reason);
		assert.deepEqual(validated, []);
	});

	it("fails open with one warning per session when the validator is unavailable", async () => {
		const { handlers } = setup({ verdict: () => ({ status: "unavailable", reason: "boot timed out" }) });
		const notices: Notice[] = [];
		const ctx = makeCtx(true, notices);
		assert.equal(await handlers.tool_call!(writeEvent("/Users/u/proj/doc.md", BROKEN_BLOCK), ctx), undefined);
		assert.equal(await handlers.tool_call!(writeEvent("/Users/u/proj/doc.md", BROKEN_BLOCK), ctx), undefined);
		assert.equal(notices.length, 1);
		assert.equal(notices[0]!.level, "warning");
	});

	it("fails open with one warning per session when the dry-run edit is unavailable", async () => {
		const { handlers } = setup({ edit: { status: "unavailable", reason: "Cannot find package" } });
		const notices: Notice[] = [];
		const ctx = makeCtx(true, notices);
		assert.equal(await handlers.tool_call!(editEvent("doc.md"), ctx), undefined);
		assert.equal(await handlers.tool_call!(editEvent("doc.md"), ctx), undefined);
		assert.equal(notices.length, 1);
	});

	it("fails open without a warning when there is no UI", async () => {
		const { handlers } = setup({ verdict: () => ({ status: "unavailable", reason: "boot timed out" }) });
		const notices: Notice[] = [];
		assert.equal(await handlers.tool_call!(writeEvent("/Users/u/proj/doc.md", BROKEN_BLOCK), makeCtx(false, notices)), undefined);
		assert.deepEqual(notices, []);
	});

	it("warns again after session_start resets the warning", async () => {
		const { handlers } = setup({ verdict: () => ({ status: "unavailable", reason: "boot timed out" }) });
		const notices: Notice[] = [];
		const ctx = makeCtx(true, notices);
		await handlers.tool_call!(writeEvent("/Users/u/proj/doc.md", BROKEN_BLOCK), ctx);
		await handlers.session_start!({}, ctx);
		await handlers.tool_call!(writeEvent("/Users/u/proj/doc.md", BROKEN_BLOCK), ctx);
		assert.equal(notices.length, 2);
	});
});

describe("/mermaid-guard command", () => {
	it("turns enforcement off and back on for the session", async () => {
		const { handlers, commands } = setup();
		const notices: Notice[] = [];
		const ctx = makeCtx(true, notices);
		await commands["mermaid-guard"].handler("off", ctx);
		assert.equal(notices.at(-1)!.level, "info");
		assert.ok(notices.at(-1)!.message.includes("disabled"), notices.at(-1)!.message);
		assert.equal(await handlers.tool_call!(writeEvent("/Users/u/proj/doc.md", BROKEN_BLOCK), ctx), undefined);
		await commands["mermaid-guard"].handler("on", ctx);
		const result = await handlers.tool_call!(writeEvent("/Users/u/proj/doc.md", BROKEN_BLOCK), ctx);
		assert.equal(result.block, true);
	});

	it("reports status for an empty argument and for an explicit status", async () => {
		const { commands } = setup();
		const notices: Notice[] = [];
		const ctx = makeCtx(true, notices);
		await commands["mermaid-guard"].handler("", ctx);
		await commands["mermaid-guard"].handler("status", ctx);
		assert.deepEqual(
			notices.map((notice) => notice.message),
			["mermaid-guard: enabled.", "mermaid-guard: enabled."],
		);
	});

	it("warns on an unknown subcommand", async () => {
		const { commands } = setup();
		const notices: Notice[] = [];
		await commands["mermaid-guard"].handler("maybe", makeCtx(true, notices));
		assert.equal(notices.length, 1);
		assert.equal(notices[0]!.level, "warning");
		assert.ok(notices[0]!.message.includes('unknown subcommand "maybe"'), notices[0]!.message);
	});

	it("completes on, off, and status by prefix", async () => {
		const { commands } = setup();
		const complete = commands["mermaid-guard"].getArgumentCompletions;
		assert.deepEqual(
			complete("").map((item: { value: string }) => item.value),
			["on", "off", "status"],
		);
		assert.deepEqual(
			complete("o").map((item: { value: string }) => item.value),
			["on", "off"],
		);
		assert.equal(complete("x"), null);
	});
});

describe("mermaid-guard session_shutdown", () => {
	it("disposes the validator", async () => {
		const { handlers, shutdown } = setup();
		await handlers.session_shutdown!({}, makeCtx());
		assert.equal(shutdown.disposed, 1);
	});
});
