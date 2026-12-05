import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createDryRunEdit } from "./edit-dry-run.ts";

interface FakeOperations {
	access: (absolutePath: string) => Promise<void>;
	readFile: (absolutePath: string) => Promise<Buffer>;
	writeFile: (absolutePath: string, content: string) => Promise<void>;
}

type FakeRun = (operations: FakeOperations, absolutePath: string, input: any) => Promise<void>;

function fakeFactory(run: FakeRun, prepare: (args: any) => any = (args) => args): any {
	return (cwd: string, options: { operations: FakeOperations }) => ({
		name: "edit",
		prepareArguments: prepare,
		execute: async (_toolCallId: string, input: any) => {
			await run(options.operations, resolve(cwd, input.path), input);
			return { content: [], details: undefined };
		},
	});
}

const replaceOldWithNew: FakeRun = async (operations, absolutePath) => {
	const before = (await operations.readFile(absolutePath)).toString("utf8");
	await operations.writeFile(absolutePath, before.replace("old", "new"));
};

describe("createDryRunEdit", () => {
	let dir: string;

	before(async () => {
		dir = await mkdtemp("/tmp/mermaid-guard-edit-");
	});

	after(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("captures pre and post content without writing to disk", async () => {
		const path = resolve(dir, "a.md");
		await writeFile(path, "old line\n");
		const dryRunEdit = createDryRunEdit(async () => fakeFactory(replaceOldWithNew));
		const result = await dryRunEdit(dir, { path: "a.md", edits: [{ oldText: "old", newText: "new" }] });
		assert.deepEqual(result, { status: "ok", preContent: "old line\n", postContent: "new line\n" });
		assert.equal(await readFile(path, "utf8"), "old line\n");
	});

	it("deep-clones input before prepareArguments so the caller's input is never mutated", async () => {
		await writeFile(resolve(dir, "b.md"), "old line\n");
		const prepare = (args: any) => {
			args.path = "mutated.md";
			return args;
		};
		const dryRunEdit = createDryRunEdit(async () => fakeFactory(replaceOldWithNew, prepare));
		const input = { path: "b.md", edits: [{ oldText: "old", newText: "new" }] };
		const result = await dryRunEdit(dir, input);
		assert.equal(result.status, "edit_failed");
		assert.equal(input.path, "b.md");
	});

	it("returns edit_failed when the file is missing", async () => {
		const dryRunEdit = createDryRunEdit(async () => fakeFactory(replaceOldWithNew));
		const result = await dryRunEdit(dir, { path: "missing.md", edits: [{ oldText: "old", newText: "new" }] });
		assert.deepEqual(result, { status: "edit_failed" });
	});

	it("returns edit_failed when execute throws", async () => {
		const run: FakeRun = async () => {
			throw new Error("Could not find the exact text");
		};
		await writeFile(resolve(dir, "c.md"), "text\n");
		const dryRunEdit = createDryRunEdit(async () => fakeFactory(run));
		const result = await dryRunEdit(dir, { path: "c.md", edits: [{ oldText: "old", newText: "new" }] });
		assert.deepEqual(result, { status: "edit_failed" });
	});

	it("returns edit_failed when no post content is captured", async () => {
		const run: FakeRun = async (operations, absolutePath) => {
			await operations.access(absolutePath);
		};
		await writeFile(resolve(dir, "d.md"), "text\n");
		const dryRunEdit = createDryRunEdit(async () => fakeFactory(run));
		const result = await dryRunEdit(dir, { path: "d.md", edits: [{ oldText: "old", newText: "new" }] });
		assert.deepEqual(result, { status: "edit_failed" });
	});

	it("returns unavailable when the Pi edit tool cannot be loaded", async () => {
		const dryRunEdit = createDryRunEdit(() => Promise.reject(new Error("Cannot find package")));
		const result = await dryRunEdit(dir, { path: "a.md", edits: [] });
		assert.equal(result.status, "unavailable");
		assert.match((result as { reason: string }).reason, /Cannot find package/);
	});
});
