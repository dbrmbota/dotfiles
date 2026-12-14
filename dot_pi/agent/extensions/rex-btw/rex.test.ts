import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	CHILD_ENV_KEY,
	REX_BTW_BOUNDS,
	REX_BTW_LABEL,
	REX_TIMEOUT_MS,
	buildCloseLayerArgs,
	buildNewLayerArgs,
	buildPiCommand,
	buildSessionViewArgs,
	buildSetLayerStateArgs,
	createRexClient,
	findFloatingLayerForBlock,
	findLayerById,
	type RexExecFn,
	type RexSessionView,
} from "./rex.ts";
import { SIDE_SESSION_SYSTEM_NOTE } from "./snapshot.ts";

function payloadOf(args: string[]): Record<string, any> {
	return JSON.parse(args.at(-1) as string);
}

const viewFixture: RexSessionView = {
	session_id: "session:1",
	active_window_id: "window:1",
	windows: [
		{
			window_id: "window:1",
			focused_block_id: "block:parent",
			layers: [
				{ layer_id: "layer:tiled", kind: "tiled", blocks: [{ block_id: "block:parent", label: "shell", flavor: "com.superlogical.terminal.shell" }] },
				{ layer_id: "layer:btw", kind: "floating", blocks: [{ block_id: "block:child", label: "btw" }] },
				{ layer_id: "layer:min", kind: "floating", state: "minimized", blocks: [{ block_id: "block:min-child", label: "btw" }] },
			],
		},
		{
			window_id: "window:2",
			layers: [{ layer_id: "layer:other", kind: "floating", blocks: [{ block_id: "block:other" }] }],
		},
	],
};

describe("constants", () => {
	it("pins bounds, label, child env key, and timeout", () => {
		assert.deepEqual(REX_BTW_BOUNDS, [0.05, 0.03, 0.9, 0.6]);
		assert.equal(REX_BTW_LABEL, "btw");
		assert.equal(CHILD_ENV_KEY, "PI_REX_BTW");
		assert.equal(REX_TIMEOUT_MS, 5000);
	});
});

describe("buildPiCommand", () => {
	it("builds the base pi command with the snapshot session and system note", () => {
		assert.deepEqual(buildPiCommand("/tmp/pi-rex-btw/x.jsonl"), [
			"pi", "--session", "/tmp/pi-rex-btw/x.jsonl", "--append-system-prompt", SIDE_SESSION_SYSTEM_NOTE,
		]);
	});

	it("appends the trimmed prompt after a -- separator", () => {
		assert.deepEqual(buildPiCommand("/tmp/x.jsonl", "  explain the last error  "), [
			"pi", "--session", "/tmp/x.jsonl", "--append-system-prompt", SIDE_SESSION_SYSTEM_NOTE, "--", "explain the last error",
		]);
	});

	it("omits the separator for missing or whitespace-only prompts", () => {
		assert.equal(buildPiCommand("/tmp/x.jsonl").includes("--"), false);
		assert.equal(buildPiCommand("/tmp/x.jsonl", "   ").includes("--"), false);
		assert.equal(buildPiCommand("/tmp/x.jsonl", "").includes("--"), false);
	});
});

describe("argv builders", () => {
	it("buildSessionViewArgs targets the block session with an empty object payload", () => {
		assert.deepEqual(buildSessionViewArgs("block:1"), ["api", "call", "-s", "block:1", "session.view", "{}"]);
	});

	it("buildNewLayerArgs emits the exact session.new_layer payload", () => {
		const args = buildNewLayerArgs("block:parent", { cwd: "/proj", snapshotPath: "/tmp/pi-rex-btw/snap.jsonl", prompt: "hi there" });
		assert.deepEqual(args.slice(0, 5), ["api", "call", "-s", "block:parent", "session.new_layer"]);
		assert.deepEqual(payloadOf(args), {
			bounds: [0.05, 0.03, 0.9, 0.6],
			focus: true,
			layout: {
				block: {
					flavor: "com.superlogical.terminal.shell",
					label: "btw",
					options: {
						command: buildPiCommand("/tmp/pi-rex-btw/snap.jsonl", "hi there"),
						cwd: "/proj",
						env: { PI_REX_BTW: "1" },
						exit: { on_completion: true },
					},
				},
			},
		});
	});

	it("buildSetLayerStateArgs sends normal+focus only for focus requests", () => {
		const focused = buildSetLayerStateArgs("block:1", "layer:1", "normal", { focus: true });
		assert.deepEqual(focused.slice(0, 5), ["api", "call", "-s", "block:1", "session.set_layer_state"]);
		assert.deepEqual(payloadOf(focused), { layer_id: "layer:1", state: "normal", focus: true });
		assert.deepEqual(payloadOf(buildSetLayerStateArgs("block:1", "layer:1", "normal")), { layer_id: "layer:1", state: "normal" });
	});

	it("buildSetLayerStateArgs omits focus for minimized even when focus is requested", () => {
		const payload = payloadOf(buildSetLayerStateArgs("block:1", "layer:1", "minimized", { focus: true }));
		assert.deepEqual(payload, { layer_id: "layer:1", state: "minimized" });
		assert.equal("focus" in payload, false);
	});

	it("buildCloseLayerArgs targets session.close_layer with the layer id", () => {
		const args = buildCloseLayerArgs("block:1", "layer:9");
		assert.deepEqual(args.slice(0, 5), ["api", "call", "-s", "block:1", "session.close_layer"]);
		assert.deepEqual(payloadOf(args), { layer_id: "layer:9" });
	});
});

describe("view parsers", () => {
	it("findLayerById finds layers across windows and misses unknown ids", () => {
		assert.equal(findLayerById(viewFixture, "layer:btw")?.kind, "floating");
		assert.equal(findLayerById(viewFixture, "layer:other")?.kind, "floating");
		assert.equal(findLayerById(viewFixture, "layer:nope"), undefined);
		assert.equal(findLayerById({ session_id: "s" }, "layer:btw"), undefined);
	});

	it("findFloatingLayerForBlock finds the floating layer holding the block", () => {
		assert.equal(findFloatingLayerForBlock(viewFixture, "block:child")?.layer_id, "layer:btw");
		assert.equal(findFloatingLayerForBlock(viewFixture, "block:min-child")?.layer_id, "layer:min");
	});

	it("findFloatingLayerForBlock ignores tiled layers and unknown blocks", () => {
		assert.equal(findFloatingLayerForBlock(viewFixture, "block:parent"), undefined);
		assert.equal(findFloatingLayerForBlock(viewFixture, "block:missing"), undefined);
		assert.equal(findFloatingLayerForBlock({ session_id: "s" }, "block:child"), undefined);
	});
});

describe("createRexClient", () => {
	function recordingClient(response: { code?: number; stdout?: string; stderr?: string } = {}) {
		const calls: Array<{ command: string; args: string[]; options: { timeout: number } }> = [];
		const exec: RexExecFn = async (command, args, options) => {
			calls.push({ command, args, options });
			return { code: response.code ?? 0, stdout: response.stdout ?? "{}", stderr: response.stderr ?? "" };
		};
		return { client: createRexClient(exec), calls };
	};

	it("view parses the session view and passes the timeout through", async () => {
		const { client, calls } = recordingClient({ stdout: JSON.stringify(viewFixture) });
		const result = await client.view("block:parent");
		assert.deepEqual(result, { ok: true, value: viewFixture });
		assert.equal(calls.length, 1);
		assert.equal(calls[0].command, "rex");
		assert.deepEqual(calls[0].args, buildSessionViewArgs("block:parent"));
		assert.deepEqual(calls[0].options, { timeout: REX_TIMEOUT_MS });
	});

	it("newBtwLayer returns layerId and first blockId from the response", async () => {
		const { client, calls } = recordingClient({ stdout: JSON.stringify({ layer_id: "layer:new", block_ids: ["block:new", "block:extra"], revision: 7 }) });
		const result = await client.newBtwLayer({ block: "block:parent", cwd: "/proj", snapshotPath: "/tmp/s.jsonl", prompt: "q" });
		assert.deepEqual(result, { ok: true, value: { layerId: "layer:new", blockId: "block:new" } });
		assert.deepEqual(calls[0].args, buildNewLayerArgs("block:parent", { cwd: "/proj", snapshotPath: "/tmp/s.jsonl", prompt: "q" }));
	});

	it("newBtwLayer yields an undefined blockId when block_ids is absent", async () => {
		const { client } = recordingClient({ stdout: JSON.stringify({ layer_id: "layer:new", revision: 7 }) });
		assert.deepEqual(await client.newBtwLayer({ block: "b", cwd: "/p", snapshotPath: "/tmp/s.jsonl" }), { ok: true, value: { layerId: "layer:new", blockId: undefined } });
	});

	it("focusLayer sends normal+focus; minimizeLayer sends minimized without focus; closeLayer closes", async () => {
		const { client, calls } = recordingClient({ stdout: JSON.stringify({ revision: 1 }) });
		assert.deepEqual(await client.focusLayer("block:1", "layer:1"), { ok: true, value: undefined });
		assert.deepEqual(payloadOf(calls.at(-1)!.args), { layer_id: "layer:1", state: "normal", focus: true });
		assert.deepEqual(await client.minimizeLayer("block:1", "layer:1"), { ok: true, value: undefined });
		const minimized = payloadOf(calls.at(-1)!.args);
		assert.deepEqual(minimized, { layer_id: "layer:1", state: "minimized" });
		assert.equal("focus" in minimized, false);
		assert.deepEqual(await client.closeLayer("block:1", "layer:1"), { ok: true, value: undefined });
		assert.equal(calls.at(-1)!.args[4], "session.close_layer");
	});

	it("maps exec rejection (ENOENT) to 'rex not found' and never throws", async () => {
		const enoent = Object.assign(new Error("spawn rex ENOENT"), { code: "ENOENT" });
		const client = createRexClient(async () => { throw enoent; });
		assert.deepEqual(await client.view("block:1"), { ok: false, error: "rex not found" });
		assert.deepEqual(await client.newBtwLayer({ block: "b", cwd: "/p", snapshotPath: "/tmp/s.jsonl" }), { ok: false, error: "rex not found" });
		assert.deepEqual(await client.closeLayer("b", "layer:1"), { ok: false, error: "rex not found" });
	});

	it("maps a non-zero exit to its trimmed stderr", async () => {
		const { client } = recordingClient({ code: 1, stdout: "", stderr: "  bad_request: no such layer\n" });
		assert.deepEqual(await client.view("block:1"), { ok: false, error: "bad_request: no such layer" });
	});

	it("falls back to a generic error when a non-zero exit has no stderr", async () => {
		const { client } = recordingClient({ code: 2, stdout: "", stderr: "" });
		assert.deepEqual(await client.focusLayer("b", "layer:1"), { ok: false, error: "rex call failed" });
	});

	it("maps invalid JSON and non-object JSON to 'unexpected rex response'", async () => {
		assert.deepEqual(await recordingClient({ stdout: "not json" }).client.view("b"), { ok: false, error: "unexpected rex response" });
		assert.deepEqual(await recordingClient({ stdout: "[1,2]" }).client.view("b"), { ok: false, error: "unexpected rex response" });
		assert.deepEqual(await recordingClient({ stdout: "null" }).client.minimizeLayer("b", "layer:1"), { ok: false, error: "unexpected rex response" });
	});

	it("treats a new_layer response without a layer_id as unexpected", async () => {
		const { client } = recordingClient({ stdout: JSON.stringify({ block_ids: [], revision: 1 }) });
		assert.deepEqual(await client.newBtwLayer({ block: "b", cwd: "/p", snapshotPath: "/tmp/s.jsonl" }), { ok: false, error: "unexpected rex response" });
	});
});
