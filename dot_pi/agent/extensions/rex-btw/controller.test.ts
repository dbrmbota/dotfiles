import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeFingerprint, createRexBtwController, type RexBtwNotifyFn } from "./controller.ts";
import type { RexClient, RexResult, RexSessionView } from "./rex.ts";
import type { SnapshotEntryLike, SnapshotFileStore } from "./snapshot.ts";

const TS = "2026-01-01T00:00:00.000Z";

function defaultBranch(): SnapshotEntryLike[] {
	return [
		{ type: "message", id: "u1", parentId: null, timestamp: TS, message: { role: "user", content: "hi" } },
		{
			type: "message", id: "a1", parentId: "u1", timestamp: TS,
			message: { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "ask_user", arguments: {} }] },
		},
	];
}

function viewWithLayer(layerId: string, blockId: string): RexSessionView {
	return {
		session_id: "session:1",
		windows: [
			{
				window_id: "window:1",
				layers: [
					{ layer_id: "layer:tiled", kind: "tiled", blocks: [{ block_id: "block:parent" }] },
					{ layer_id: layerId, kind: "floating", blocks: [{ block_id: blockId, label: "btw" }] },
				],
			},
		],
	};
}

interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void }
function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => { resolve = res; });
	return { promise, resolve };
}

function makeHarness() {
	const env: { block: string | undefined; leaf: string | null; branch: SnapshotEntryLike[] } = {
		block: "block:parent",
		leaf: "a1",
		branch: defaultBranch(),
	};
	const notifications: Array<{ message: string; level?: string }> = [];
	const notify: RexBtwNotifyFn = (message, level) => { notifications.push({ message, level }); };

	const rexState = {
		viewResult: { ok: true, value: viewWithLayer("layer:btw", "block:child") } as RexResult<RexSessionView>,
		newLayerResult: { ok: true, value: { layerId: "layer:btw", blockId: "block:child" } } as RexResult<{ layerId: string; blockId: string | undefined }>,
		focusResult: { ok: true, value: undefined } as RexResult<void>,
		closeResult: { ok: true, value: undefined } as RexResult<void>,
		minimizeResult: { ok: true, value: undefined } as RexResult<void>,
		newLayerHandler: null as null | (() => Promise<RexResult<{ layerId: string; blockId: string | undefined }>>),
	};
	const rexCalls = {
		view: [] as string[],
		newBtwLayer: [] as Array<{ block: string; cwd: string; snapshotPath: string; prompt?: string }>,
		focusLayer: [] as Array<{ block: string; layerId: string }>,
		minimizeLayer: [] as Array<{ block: string; layerId: string }>,
		closeLayer: [] as Array<{ block: string; layerId: string }>,
	};
	const rex: RexClient = {
		async view(block) { rexCalls.view.push(block); return rexState.viewResult; },
		async newBtwLayer(opts) { rexCalls.newBtwLayer.push({ ...opts }); return rexState.newLayerHandler ? rexState.newLayerHandler() : rexState.newLayerResult; },
		async focusLayer(block, layerId) { rexCalls.focusLayer.push({ block, layerId }); return rexState.focusResult; },
		async minimizeLayer(block, layerId) { rexCalls.minimizeLayer.push({ block, layerId }); return rexState.minimizeResult; },
		async closeLayer(block, layerId) { rexCalls.closeLayer.push({ block, layerId }); return rexState.closeResult; },
	};

	const storeState = { writes: [] as Array<{ path: string; jsonl: string }>, unlinks: [] as string[], prunes: 0 };
	let writeCount = 0;
	const store: SnapshotFileStore = {
		writeSnapshot(jsonl) {
			const path = `/tmp/fake/snap-${++writeCount}.jsonl`;
			storeState.writes.push({ path, jsonl });
			return path;
		},
		unlinkQuietly(path) { storeState.unlinks.push(path); },
		pruneStale() { storeState.prunes += 1; },
	};

	const controller = createRexBtwController({
		rex,
		store,
		getBlock: () => env.block,
		getBranch: () => env.branch,
		getLeafId: () => env.leaf,
		getCwd: () => "/proj",
		notify,
	});
	return { controller, env, notifications, rexState, rexCalls, storeState };
}

function lastSyntheticText(jsonl: string): string {
	const lines = jsonl.trim().split("\n").map((line) => JSON.parse(line));
	const synthetic = lines.filter((line) => line.message?.role === "toolResult").at(-1);
	return synthetic?.message?.content?.[0]?.text ?? "";
}

describe("computeFingerprint", () => {
	it("uses root for a null leaf and sorts in-flight ids", () => {
		assert.equal(computeFingerprint(null, []), "root|");
		assert.equal(computeFingerprint("a1", ["call_2", "call_1"]), "a1|call_1,call_2");
		assert.equal(computeFingerprint("a1", new Set(["call_1"])), "a1|call_1");
	});
});

describe("openOrFocus", () => {
	it("notifies and does nothing when REX_BLOCK is missing", async () => {
		const h = makeHarness();
		h.env.block = undefined;
		await h.controller.openOrFocus();
		assert.equal(h.notifications.length, 1);
		assert.match(h.notifications[0].message, /REX_BLOCK is not set/);
		assert.equal(h.notifications[0].level, "error");
		assert.equal(h.rexCalls.view.length + h.rexCalls.newBtwLayer.length, 0);
		assert.equal(h.storeState.writes.length, 0);
		h.env.block = "";
		await h.controller.openOrFocus({ prompt: "hi" });
		assert.equal(h.notifications.length, 2);
		assert.equal(h.storeState.writes.length, 0);
	});

	it("fresh launch writes a snapshot, spawns the layer, and prunes stale files", async () => {
		const h = makeHarness();
		h.controller.onToolExecutionStart({ toolCallId: "call_1", toolName: "ask_user" });
		await h.controller.openOrFocus();
		assert.equal(h.rexCalls.view.length, 0); // no pane yet: no view query
		assert.equal(h.storeState.writes.length, 1);
		assert.deepEqual(h.rexCalls.newBtwLayer, [{ block: "block:parent", cwd: "/proj", snapshotPath: "/tmp/fake/snap-1.jsonl", prompt: undefined }]);
		assert.equal(h.storeState.prunes, 1);
		assert.deepEqual(h.controller.getActivePane(), {
			layerId: "layer:btw", blockId: "block:child", snapshotPath: "/tmp/fake/snap-1.jsonl", fingerprint: "a1|call_1",
		});
		// Snapshot carries the in-flight tool as an executing pending result.
		assert.equal(lastSyntheticText(h.storeState.writes[0].jsonl), "[Pending in parent session — currently executing or awaiting user input]");
		const header = JSON.parse(h.storeState.writes[0].jsonl.trim().split("\n")[0]);
		assert.equal(header.cwd, "/proj");
	});

	it("smart reuse focuses the existing pane without rewriting the snapshot", async () => {
		const h = makeHarness();
		h.controller.onToolExecutionStart({ toolCallId: "call_1", toolName: "ask_user" });
		await h.controller.openOrFocus();
		await h.controller.openOrFocus();
		await h.controller.openOrFocus({ prompt: "   " }); // whitespace prompt counts as no prompt
		assert.equal(h.rexCalls.view.length, 2);
		assert.deepEqual(h.rexCalls.focusLayer, [
			{ block: "block:parent", layerId: "layer:btw" },
			{ block: "block:parent", layerId: "layer:btw" },
		]);
		assert.equal(h.storeState.writes.length, 1);
		assert.equal(h.rexCalls.newBtwLayer.length, 1);
		assert.equal(h.rexCalls.closeLayer.length, 0);
	});

	it("closes the stale pane and spawns fresh when the parent advances", async () => {
		const h = makeHarness();
		await h.controller.openOrFocus();
		h.env.leaf = "u2";
		await h.controller.openOrFocus();
		assert.deepEqual(h.rexCalls.closeLayer, [{ block: "block:parent", layerId: "layer:btw" }]);
		assert.deepEqual(h.storeState.unlinks, ["/tmp/fake/snap-1.jsonl"]);
		assert.equal(h.storeState.writes.length, 2);
		assert.equal(h.rexCalls.newBtwLayer.length, 2);
		assert.equal(h.controller.getActivePane()?.snapshotPath, "/tmp/fake/snap-2.jsonl");
		assert.equal(h.controller.getActivePane()?.fingerprint, "u2|");
		assert.equal(h.storeState.prunes, 2);
	});

	it("/btw <prompt> always spawns fresh and closes the old layer, even on the same turn", async () => {
		const h = makeHarness();
		await h.controller.openOrFocus();
		await h.controller.openOrFocus({ prompt: "explain the last error" });
		assert.deepEqual(h.rexCalls.closeLayer, [{ block: "block:parent", layerId: "layer:btw" }]);
		assert.deepEqual(h.storeState.unlinks, ["/tmp/fake/snap-1.jsonl"]);
		assert.equal(h.rexCalls.focusLayer.length, 0);
		assert.equal(h.rexCalls.newBtwLayer.length, 2);
		assert.equal(h.rexCalls.newBtwLayer[1].prompt, "explain the last error");
	});

	it("recovers when the pane was closed externally: unlinks the old snapshot without closing", async () => {
		const h = makeHarness();
		await h.controller.openOrFocus();
		h.rexState.viewResult = { ok: true, value: { session_id: "session:1", windows: [{ window_id: "window:1", layers: [{ layer_id: "layer:tiled", kind: "tiled", blocks: [{ block_id: "block:parent" }] }] }] } };
		await h.controller.openOrFocus();
		assert.deepEqual(h.storeState.unlinks, ["/tmp/fake/snap-1.jsonl"]);
		assert.equal(h.rexCalls.closeLayer.length, 0);
		assert.equal(h.storeState.writes.length, 2);
		assert.equal(h.controller.getActivePane()?.snapshotPath, "/tmp/fake/snap-2.jsonl");
	});

	it("view failure aborts without a duplicate spawn and keeps the pane", async () => {
		const h = makeHarness();
		await h.controller.openOrFocus();
		h.rexState.viewResult = { ok: false, error: "rex not found" };
		await h.controller.openOrFocus();
		assert.equal(h.storeState.writes.length, 1);
		assert.equal(h.rexCalls.newBtwLayer.length, 1);
		assert.equal(h.rexCalls.closeLayer.length + h.rexCalls.focusLayer.length, 0);
		assert.equal(h.controller.getActivePane()?.snapshotPath, "/tmp/fake/snap-1.jsonl");
		assert.match(h.notifications.at(-1)?.message ?? "", /failed to inspect Rex session: rex not found/);
	});

	it("newBtwLayer failure unlinks the newly written snapshot and keeps no pane", async () => {
		const h = makeHarness();
		h.rexState.newLayerResult = { ok: false, error: "conflict: too many blocks" };
		await h.controller.openOrFocus();
		assert.deepEqual(h.storeState.unlinks, ["/tmp/fake/snap-1.jsonl"]);
		assert.equal(h.controller.getActivePane(), null);
		assert.equal(h.storeState.prunes, 0);
		assert.match(h.notifications.at(-1)?.message ?? "", /failed to open side session: conflict/);
		assert.equal(h.controller.isBusy(), false);
	});

	it("ignores concurrent triggers while busy", async () => {
		const h = makeHarness();
		const gate = deferred<RexResult<{ layerId: string; blockId: string | undefined }>>();
		h.rexState.newLayerHandler = () => gate.promise;
		const first = h.controller.openOrFocus();
		assert.equal(h.controller.isBusy(), true);
		await h.controller.openOrFocus();
		await h.controller.openOrFocus({ prompt: "dup" });
		assert.equal(h.rexCalls.newBtwLayer.length, 1);
		assert.equal(h.storeState.writes.length, 1);
		gate.resolve({ ok: true, value: { layerId: "layer:btw", blockId: "block:child" } });
		await first;
		assert.equal(h.controller.isBusy(), false);
		assert.equal(h.controller.getActivePane()?.layerId, "layer:btw");
	});

	it("close failure aborts and keeps the existing pane (no unlink, no spawn)", async () => {
		const h = makeHarness();
		await h.controller.openOrFocus();
		h.env.leaf = "u2";
		h.rexState.closeResult = { ok: false, error: "not_found" };
		await h.controller.openOrFocus();
		assert.equal(h.storeState.writes.length, 1);
		assert.deepEqual(h.storeState.unlinks, []);
		assert.equal(h.controller.getActivePane()?.snapshotPath, "/tmp/fake/snap-1.jsonl");
		assert.match(h.notifications.at(-1)?.message ?? "", /failed to close stale side session/);
	});

	it("focus failure notifies and keeps the pane without respawning", async () => {
		const h = makeHarness();
		await h.controller.openOrFocus();
		h.rexState.focusResult = { ok: false, error: "bad_request" };
		await h.controller.openOrFocus();
		assert.equal(h.storeState.writes.length, 1);
		assert.equal(h.rexCalls.newBtwLayer.length, 1);
		assert.equal(h.controller.getActivePane()?.snapshotPath, "/tmp/fake/snap-1.jsonl");
		assert.match(h.notifications.at(-1)?.message ?? "", /failed to focus side session/);
	});

	it("tool_execution_end removes the tool from in-flight tracking", async () => {
		const h = makeHarness();
		h.controller.onToolExecutionStart({ toolCallId: "call_1", toolName: "ask_user" });
		h.controller.onToolExecutionEnd("call_1");
		await h.controller.openOrFocus();
		assert.equal(h.controller.getActivePane()?.fingerprint, "a1|");
		assert.equal(lastSyntheticText(h.storeState.writes[0].jsonl), "[Pending in parent session — queued, not yet executed]");
	});

	it("onSessionReset clears in-flight tools but keeps the pane, so the next trigger respawns fresh", async () => {
		const h = makeHarness();
		h.controller.onToolExecutionStart({ toolCallId: "call_1", toolName: "ask_user" });
		await h.controller.openOrFocus();
		h.controller.onSessionReset();
		assert.equal(h.controller.getActivePane()?.snapshotPath, "/tmp/fake/snap-1.jsonl"); // pane kept
		await h.controller.openOrFocus(); // same leaf, but fingerprint changed (tools cleared)
		assert.deepEqual(h.rexCalls.closeLayer, [{ block: "block:parent", layerId: "layer:btw" }]);
		assert.equal(h.storeState.writes.length, 2);
		assert.equal(lastSyntheticText(h.storeState.writes[1].jsonl), "[Pending in parent session — queued, not yet executed]");
	});
});

describe("minimizeSelf", () => {
	it("minimizes the floating layer holding this block", async () => {
		const h = makeHarness();
		h.env.block = "block:child";
		const selfNotes: Array<{ message: string; level?: string }> = [];
		await h.controller.minimizeSelf((message, level) => { selfNotes.push({ message, level }); });
		assert.deepEqual(h.rexCalls.minimizeLayer, [{ block: "block:child", layerId: "layer:btw" }]);
		assert.deepEqual(selfNotes, []);
	});

	it("falls back with a warning when this block is not in a floating layer", async () => {
		const h = makeHarness();
		h.env.block = "block:child";
		h.rexState.viewResult = { ok: true, value: { session_id: "session:1", windows: [{ window_id: "window:1", layers: [{ layer_id: "layer:tiled", kind: "tiled", blocks: [{ block_id: "block:child" }] }] }] } };
		const selfNotes: Array<{ message: string; level?: string }> = [];
		await h.controller.minimizeSelf((message, level) => { selfNotes.push({ message, level }); });
		assert.equal(h.rexCalls.minimizeLayer.length, 0);
		assert.equal(selfNotes.length, 1);
		assert.equal(selfNotes[0].level, "warning");
		assert.match(selfNotes[0].message, /floating layer/);
	});

	it("notifies via deps when no notify argument is given, and reports view failures", async () => {
		const h = makeHarness();
		h.env.block = "block:child";
		h.rexState.viewResult = { ok: false, error: "rex not found" };
		await h.controller.minimizeSelf();
		assert.equal(h.rexCalls.minimizeLayer.length, 0);
		assert.match(h.notifications.at(-1)?.message ?? "", /failed to inspect Rex session/);
	});

	it("reports a missing REX_BLOCK instead of minimizing", async () => {
		const h = makeHarness();
		h.env.block = undefined;
		await h.controller.minimizeSelf();
		assert.equal(h.rexCalls.view.length, 0);
		assert.match(h.notifications.at(-1)?.message ?? "", /REX_BLOCK is not set/);
	});
});
