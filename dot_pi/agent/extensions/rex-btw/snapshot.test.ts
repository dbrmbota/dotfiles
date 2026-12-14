import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	SNAPSHOT_DIR,
	SNAPSHOT_MAX_AGE_MS,
	buildSnapshotJsonl,
	createSnapshotFileStore,
	type SnapshotEntryLike,
} from "./snapshot.ts";

const TS = "2026-01-01T00:00:00.000Z";
const NOW = 1767225600000; // 2026-01-01T00:00:00.000Z

function entry(partial: Partial<SnapshotEntryLike> & { id: string }): SnapshotEntryLike {
	return { type: "message", parentId: null, timestamp: TS, ...partial };
}
function user(id: string, parentId: string | null = null): SnapshotEntryLike {
	return entry({ id, parentId, message: { role: "user", content: "hi", timestamp: NOW } });
}
function assistant(id: string, parentId: string | null, toolCalls: Array<{ id: string; name: string }>): SnapshotEntryLike {
	return entry({
		id,
		parentId,
		message: {
			role: "assistant",
			content: toolCalls.map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: {} })),
			timestamp: NOW,
		},
	});
}
function toolResult(id: string, parentId: string | null, toolCallId: string, toolName: string): SnapshotEntryLike {
	return entry({
		id,
		parentId,
		message: { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "done" }], isError: false, timestamp: NOW },
	});
}
function parse(jsonl: string): Array<Record<string, any>> {
	return jsonl.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
function build(overrides: Partial<Parameters<typeof buildSnapshotJsonl>[0]> = {}) {
	let n = 0;
	return buildSnapshotJsonl({
		cwd: "/proj",
		branch: [],
		inFlightTools: new Map(),
		now: () => NOW,
		sessionId: "sess-1",
		generateId: () => `synth-${++n}`,
		...overrides,
	});
}

describe("buildSnapshotJsonl", () => {
	it("emits a valid single-line v3 header for an empty branch", () => {
		const { jsonl, pendingToolCallIds, leafId } = build();
		const lines = parse(jsonl);
		assert.equal(lines.length, 1);
		assert.deepEqual(lines[0], { type: "session", version: 3, id: "sess-1", timestamp: TS, cwd: "/proj" });
		assert.deepEqual(pendingToolCallIds, []);
		assert.equal(leafId, null);
	});

	it("includes parentSession in the header only when provided", () => {
		assert.equal(parse(build({ parentSession: "/parent/sess.jsonl" }).jsonl)[0].parentSession, "/parent/sess.jsonl");
		assert.equal("parentSession" in parse(build().jsonl)[0], false);
	});

	it("strips active-agent/agent-grants and re-chains parentId across kept entries", () => {
		const branch: SnapshotEntryLike[] = [
			user("u1"),
			entry({ type: "custom", id: "c1", parentId: "u1", customType: "active-agent", data: { name: "plan" } }),
			assistant("a1", "c1", []),
			entry({ type: "custom", id: "c2", parentId: "a1", customType: "agent-grants", data: { tools: ["ask_user"] } }),
			user("u2", "c2"),
			entry({ type: "custom", id: "c3", parentId: "u2", customType: "other-ext", data: { keep: true } }),
		];
		const { jsonl, leafId } = build({ branch });
		const lines = parse(jsonl);
		assert.deepEqual(lines.slice(1).map((line) => line.id), ["u1", "a1", "u2", "c3"]);
		assert.deepEqual(lines.slice(1).map((line) => line.parentId), [null, "u1", "a1", "u2"]);
		assert.equal(leafId, "c3");
		// Original entries are not mutated.
		assert.equal(branch[2].parentId, "c1");
	});

	it("strips label/context_edit entries targeting stripped entries, keeps them otherwise", () => {
		const branch: SnapshotEntryLike[] = [
			user("u1"),
			entry({ type: "custom", id: "c1", parentId: "u1", customType: "active-agent", data: { name: "plan" } }),
			entry({ type: "label", id: "l1", parentId: "c1", targetId: "c1", label: "x" }),
			entry({ type: "context_edit", id: "e1", parentId: "l1", targetId: "c1", replacement: null }),
			entry({ type: "label", id: "l2", parentId: "e1", targetId: "u1", label: "kept" }),
			entry({ type: "context_edit", id: "e2", parentId: "l2", targetId: "u1", replacement: { content: "edited" } }),
		];
		const lines = parse(build({ branch }).jsonl);
		assert.deepEqual(lines.slice(1).map((line) => line.id), ["u1", "l2", "e2"]);
		assert.deepEqual(lines.slice(1).map((line) => line.parentId), [null, "u1", "l2"]);
	});

	it("remaps compaction firstKeptEntryId past stripped entries", () => {
		const branch: SnapshotEntryLike[] = [
			user("u1"),
			entry({ type: "custom", id: "c1", parentId: "u1", customType: "active-agent" }),
			user("u2", "c1"),
			entry({ type: "compaction", id: "comp", parentId: "u2", summary: "s", firstKeptEntryId: "c1", tokensBefore: 10 }),
			user("u3", "comp"),
		];
		const lines = parse(build({ branch }).jsonl);
		const compaction = lines.find((line) => line.type === "compaction");
		assert.equal(compaction.firstKeptEntryId, "u2");
	});

	it("falls back to the compaction id when no kept entry precedes it after the stripped entry (retain-none)", () => {
		const branch: SnapshotEntryLike[] = [
			user("u1"),
			entry({ type: "custom", id: "c1", parentId: "u1", customType: "agent-grants" }),
			entry({ type: "compaction", id: "comp", parentId: "c1", summary: "s", firstKeptEntryId: "c1", tokensBefore: 10 }),
		];
		const lines = parse(build({ branch }).jsonl);
		assert.equal(lines.find((line) => line.type === "compaction").firstKeptEntryId, "comp");
	});

	it("leaves a compaction firstKeptEntryId pointing at a kept entry unchanged", () => {
		const branch: SnapshotEntryLike[] = [
			user("u1"),
			user("u2", "u1"),
			entry({ type: "compaction", id: "comp", parentId: "u2", summary: "s", firstKeptEntryId: "u1", tokensBefore: 10 }),
		];
		const lines = parse(build({ branch }).jsonl);
		assert.equal(lines.find((line) => line.type === "compaction").firstKeptEntryId, "u1");
	});

	it("synthesizes a pending toolResult for a single unanswered toolCall, with executing text when in flight", () => {
		const branch: SnapshotEntryLike[] = [user("u1"), assistant("a1", "u1", [{ id: "call_1", name: "ask_user" }])];
		const inFlightTools = new Map([[ "call_1", { toolCallId: "call_1", toolName: "ask_user" } ]]);
		const { jsonl, pendingToolCallIds, leafId } = build({ branch, inFlightTools });
		const lines = parse(jsonl);
		assert.deepEqual(pendingToolCallIds, ["call_1"]);
		const synthetic = lines.at(-1);
		assert.equal(synthetic.type, "message");
		assert.equal(synthetic.id, "synth-1");
		assert.equal(synthetic.parentId, "a1");
		assert.equal(leafId, "synth-1");
		assert.equal(synthetic.message.role, "toolResult");
		assert.equal(synthetic.message.toolCallId, "call_1");
		assert.equal(synthetic.message.toolName, "ask_user");
		assert.equal(synthetic.message.isError, false);
		assert.equal(synthetic.message.timestamp, NOW);
		assert.equal(synthetic.message.content[0].text, "[Pending in parent session — currently executing or awaiting user input]");
	});

	it("synthesizes parallel unanswered calls in order, queued text for siblings not yet started, and skips answered calls", () => {
		const branch: SnapshotEntryLike[] = [
			user("u1"),
			assistant("a1", "u1", [
				{ id: "call_done", name: "read" },
				{ id: "call_live", name: "ask_user" },
				{ id: "call_queued", name: "bash" },
			]),
			toolResult("t1", "a1", "call_done", "read"),
		];
		const inFlightTools = new Map([[ "call_live", { toolCallId: "call_live", toolName: "ask_user" } ]]);
		const { jsonl, pendingToolCallIds, leafId } = build({ branch, inFlightTools });
		const lines = parse(jsonl);
		assert.deepEqual(pendingToolCallIds, ["call_live", "call_queued"]);
		const synthetics = lines.slice(-2);
		assert.deepEqual(synthetics.map((line) => line.id), ["synth-1", "synth-2"]);
		assert.deepEqual(synthetics.map((line) => line.parentId), ["t1", "synth-1"]);
		assert.equal(leafId, "synth-2");
		assert.equal(synthetics[0].message.content[0].text, "[Pending in parent session — currently executing or awaiting user input]");
		assert.equal(synthetics[1].message.toolName, "bash");
		assert.equal(synthetics[1].message.isError, false);
		assert.equal(synthetics[1].message.content[0].text, "[Pending in parent session — queued, not yet executed]");
	});

	it("does not synthesize when every toolCall is answered", () => {
		const branch: SnapshotEntryLike[] = [
			user("u1"),
			assistant("a1", "u1", [{ id: "call_1", name: "read" }]),
			toolResult("t1", "a1", "call_1", "read"),
		];
		const { jsonl, pendingToolCallIds, leafId } = build({ branch });
		assert.deepEqual(pendingToolCallIds, []);
		assert.equal(leafId, "t1");
		assert.equal(parse(jsonl).length, 4); // header + 3 entries
	});
});

describe("createSnapshotFileStore", () => {
	it("exposes the default snapshot dir and max age constants", () => {
		assert.equal(SNAPSHOT_DIR, "/tmp/pi-rex-btw");
		assert.equal(SNAPSHOT_MAX_AGE_MS, 24 * 60 * 60 * 1000);
	});

	it("writes snapshots with mode 0o600 under the dir, creating it when missing", () => {
		const root = mkdtempSync(join(tmpdir(), "rex-btw-test-"));
		try {
			const dir = join(root, "nested", "snaps");
			const store = createSnapshotFileStore(dir, () => NOW);
			const path = store.writeSnapshot("{\"type\":\"session\"}\n");
			assert.ok(path.startsWith(dir + "/"));
			assert.ok(path.endsWith(".jsonl"));
			assert.equal(statSync(path).mode & 0o777, 0o600);
			const second = store.writeSnapshot("{}");
			assert.notEqual(second, path);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("unlinkQuietly removes files and ignores missing ones", () => {
		const root = mkdtempSync(join(tmpdir(), "rex-btw-test-"));
		try {
			const store = createSnapshotFileStore(root);
			const path = store.writeSnapshot("{}");
			store.unlinkQuietly(path);
			assert.equal(existsSync(path), false);
			store.unlinkQuietly(path); // no throw
			store.unlinkQuietly(join(root, "never-existed.jsonl"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("pruneStale removes only stale .jsonl files", () => {
		const root = mkdtempSync(join(tmpdir(), "rex-btw-test-"));
		try {
			const store = createSnapshotFileStore(root, () => NOW);
			const oldJsonl = join(root, "old.jsonl");
			const freshJsonl = join(root, "fresh.jsonl");
			const oldOther = join(root, "old.txt");
			for (const path of [oldJsonl, freshJsonl, oldOther]) writeFileSync(path, "{}");
			const oldDate = new Date(NOW - SNAPSHOT_MAX_AGE_MS - 1000);
			utimesSync(oldJsonl, oldDate, oldDate);
			utimesSync(oldOther, oldDate, oldDate);
			utimesSync(freshJsonl, new Date(NOW), new Date(NOW));
			store.pruneStale();
			assert.equal(existsSync(oldJsonl), false);
			assert.equal(existsSync(freshJsonl), true);
			assert.equal(existsSync(oldOther), true);
			// Custom maxAge: fresh file becomes stale under a tiny window.
			store.pruneStale(0);
			assert.equal(existsSync(freshJsonl), true); // age 0 is not > 0
			store.pruneStale(-1);
			assert.equal(existsSync(freshJsonl), false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("pruneStale is a no-op when the dir does not exist", () => {
		const store = createSnapshotFileStore(join(tmpdir(), "rex-btw-definitely-missing-dir", "nope"));
		store.pruneStale();
	});
});
