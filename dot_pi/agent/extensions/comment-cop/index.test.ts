import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { type Finding, POLICY } from "./analyze.ts";
import { type CommentCopDeps, registerCommentCop } from "./index.ts";

type Handler = (event: any, ctx: any) => any;
type Result = any;

const GUIDELINE = `Code comment policy (hook-enforced): ${POLICY}`;
const PRE_EXISTING: Finding = {
	path: "old.go",
	number: 4,
	rule: "comment-density",
	text: "3 comment lines for 0 code lines in one change",
};
const NEW_FINDING: Finding = {
	path: "main.go",
	number: 2,
	rule: "change-history",
	text: "We removed the fallback because it was unsafe.",
};
const BAD_EDIT = {
	toolName: "edit",
	input: {
		path: "main.go",
		edits: [{ oldText: "run()", newText: "// We removed the fallback because it was unsafe.\nrun()" }],
	},
};

function makeContext(notices: string[]): Record<string, any> {
	return {
		cwd: "/work/project",
		hasUI: true,
		sessionManager: {
			getSessionFile: () => "/sessions/a.jsonl",
			getSessionId: () => "session-a",
		},
		ui: { notify: (message: string) => notices.push(message) },
	};
}

function createHarness() {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => any }>();
	const notices: string[] = [];
	const ctx = makeContext(notices);
	const state = {
		findings: [] as Finding[],
		files: new Map<string, string>(),
		readCalls: [] as string[],
		readFailure: undefined as Error | undefined,
	};
	const deps: CommentCopDeps = {
		worktreeFindings: () => state.findings,
		readFile: (filePath: string) => {
			state.readCalls.push(filePath);
			if (state.readFailure) throw state.readFailure;
			return state.files.get(filePath);
		},
	};
	const pi = {
		on: (event: string, handler: Handler) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerCommand: (name: string, options: { handler: (args: string, ctx: any) => any }) => {
			commands.set(name, options);
		},
	};
	registerCommentCop(pi as any, deps);

	async function fire(event: string, payload: unknown): Promise<Result> {
		let result: Result;
		for (const handler of handlers.get(event) ?? []) {
			const returned = await handler(payload, ctx);
			if (result === undefined) result = returned;
		}
		return result;
	}

	async function command(args: string): Promise<void> {
		await commands.get("comment-cop")?.handler(args, ctx);
	}

	return { fire, command, state, notices };
}

describe("before_agent_start", () => {
	it("adds the policy guideline once without returning message or systemPrompt", async () => {
		const h = createHarness();
		const options = { promptGuidelines: ["Use read instead of cat."] };
		const first = await h.fire("before_agent_start", { systemPromptOptions: options });
		await h.fire("before_agent_start", { systemPromptOptions: options });
		assert.equal(first?.message, undefined);
		assert.equal(first?.systemPrompt, undefined);
		assert.deepEqual(options.promptGuidelines, ["Use read instead of cat.", GUIDELINE]);
	});

	it("refreshes the baseline so pre-existing findings are not blamed", async () => {
		const h = createHarness();
		h.state.findings = [];
		await h.fire("session_start", {});
		h.state.findings = [PRE_EXISTING];
		await h.fire("before_agent_start", { systemPromptOptions: { promptGuidelines: [] } });
		h.state.findings = [PRE_EXISTING, NEW_FINDING];
		const result = await h.fire("agent_before_settle", { entries: [] });
		assert.equal(result.entries.length, 1);
		const content = String(result.entries[0].content);
		assert.match(content, /main\.go/);
		assert.doesNotMatch(content, /old\.go/);
	});
});

describe("tool_call", () => {
	it("blocks an edit that adds a change-history comment without terminate", async () => {
		const h = createHarness();
		const result = await h.fire("tool_call", BAD_EDIT);
		assert.equal(result?.block, true);
		assert.equal(result?.terminate, undefined);
		assert.match(String(result?.reason), /change-history/);
	});

	it("allows a clean edit", async () => {
		const h = createHarness();
		const result = await h.fire("tool_call", {
			toolName: "edit",
			input: { path: "main.go", edits: [{ oldText: "run()", newText: "run()\nstop()" }] },
		});
		assert.equal(result, undefined);
	});

	it("blocks a write that adds a violation to a new file", async () => {
		const h = createHarness();
		const result = await h.fire("tool_call", {
			toolName: "write",
			input: { path: "main.go", content: "package main\n// We removed the fallback because it was unsafe.\n" },
		});
		assert.equal(result?.block, true);
	});

	it("ignores tools other than edit and write", async () => {
		const h = createHarness();
		const result = await h.fire("tool_call", {
			toolName: "bash",
			input: { command: "# We removed the fallback because it was unsafe." },
		});
		assert.equal(result, undefined);
	});

	it("subtracts lines already in the file on write", async () => {
		const h = createHarness();
		h.state.files.set("/work/project/main.go", "package main\n// Loop through rows.\n");

		const kept = await h.fire("tool_call", {
			toolName: "write",
			input: { path: "main.go", content: "package main\n// Loop through rows.\nrun()\n" },
		});
		assert.equal(kept, undefined);
		assert.ok(h.state.readCalls.includes("/work/project/main.go"));

		const added = await h.fire("tool_call", {
			toolName: "write",
			input: {
				path: "main.go",
				content: "package main\n// Loop through rows.\n// We removed the fallback because it was unsafe.\n",
			},
		});
		assert.equal(added?.block, true);
	});

	it("fails open when analysis throws", async () => {
		const h = createHarness();
		h.state.readFailure = new Error("boom");
		const result = await h.fire("tool_call", {
			toolName: "write",
			input: { path: "main.go", content: "package main\n// We removed the fallback because it was unsafe.\n" },
		});
		assert.equal(result, undefined);
	});
});

describe("agent_before_settle", () => {
	it("appends a hidden custom message to existing entries and continues the run", async () => {
		const h = createHarness();
		h.state.findings = [];
		await h.fire("session_start", {});
		h.state.findings = [NEW_FINDING];
		const existing = { type: "custom", customType: "other", content: "x", display: false };
		const result = await h.fire("agent_before_settle", { entries: [existing] });
		assert.equal(result?.continue, true);
		assert.equal(result.entries.length, 2);
		assert.deepEqual(result.entries[0], existing);
		const message = result.entries[1];
		assert.equal(message.type, "custom_message");
		assert.equal(message.customType, "comment-cop");
		assert.equal(message.display, false);
		assert.match(String(message.content), /change-history/);
	});

	it("fires at most once per run", async () => {
		const h = createHarness();
		h.state.findings = [];
		await h.fire("session_start", {});
		h.state.findings = [NEW_FINDING];
		const first = await h.fire("agent_before_settle", { entries: [] });
		assert.equal(first?.continue, true);
		const second = await h.fire("agent_before_settle", { entries: [] });
		assert.equal(second, undefined);
	});

	it("stays silent when the findings were already in the baseline", async () => {
		const h = createHarness();
		h.state.findings = [PRE_EXISTING];
		await h.fire("session_start", {});
		const result = await h.fire("agent_before_settle", { entries: [] });
		assert.equal(result, undefined);
	});
});

describe("/comment-cop command", () => {
	it("off disables the hooks and the guideline injection", async () => {
		const h = createHarness();
		h.state.findings = [];
		await h.fire("session_start", {});
		await h.command("off");
		assert.equal(h.notices.length, 1);

		const options = { promptGuidelines: [] as string[] };
		await h.fire("before_agent_start", { systemPromptOptions: options });
		assert.deepEqual(options.promptGuidelines, []);

		assert.equal(await h.fire("tool_call", BAD_EDIT), undefined);

		h.state.findings = [NEW_FINDING];
		assert.equal(await h.fire("agent_before_settle", { entries: [] }), undefined);
	});

	it("on refreshes the baseline and re-enables the hooks", async () => {
		const h = createHarness();
		h.state.findings = [];
		await h.fire("session_start", {});
		await h.command("off");
		h.state.findings = [PRE_EXISTING];
		await h.command("on");
		assert.equal(h.notices.length, 2);

		h.state.findings = [PRE_EXISTING, NEW_FINDING];
		const result = await h.fire("agent_before_settle", { entries: [] });
		assert.equal(result.entries.length, 1);
		const content = String(result.entries[0].content);
		assert.match(content, /main\.go/);
		assert.doesNotMatch(content, /old\.go/);

		const options = { promptGuidelines: [] as string[] };
		await h.fire("before_agent_start", { systemPromptOptions: options });
		assert.deepEqual(options.promptGuidelines, [GUIDELINE]);
	});

	it("status reports whether the cop is enabled", async () => {
		const h = createHarness();
		await h.command("");
		assert.match(h.notices.at(-1) ?? "", /enabled/i);
		assert.doesNotMatch(h.notices.at(-1) ?? "", /disabled/i);

		await h.command("off");
		await h.command("status");
		assert.match(h.notices.at(-1) ?? "", /disabled/i);
	});

	it("session_start re-enables the hooks after off", async () => {
		const h = createHarness();
		await h.fire("session_start", {});
		await h.command("off");
		await h.fire("session_start", {});
		const result = await h.fire("tool_call", BAD_EDIT);
		assert.equal(result?.block, true);
	});
});
