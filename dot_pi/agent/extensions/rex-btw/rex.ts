import { execFile } from "node:child_process";
import { SIDE_SESSION_SYSTEM_NOTE } from "./snapshot.ts";

export const REX_BTW_BOUNDS: readonly [number, number, number, number] = [0.05, 0.03, 0.9, 0.6];
export const REX_BTW_LABEL = "btw";
export const CHILD_ENV_KEY = "PI_REX_BTW";
export const REX_TIMEOUT_MS = 5000;

export type RexExecFn = (
	command: string,
	args: string[],
	options: { timeout: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

export type RexResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface RexViewLayer {
	layer_id: string;
	kind: string;
	state?: string;
	blocks?: Array<{ block_id: string; label?: string; flavor?: string }>;
}

export interface RexSessionView {
	session_id: string;
	active_window_id?: string | null;
	windows?: Array<{ window_id: string; focused_block_id?: string | null; layers?: RexViewLayer[] }>;
}

export interface RexClient {
	view(block: string): Promise<RexResult<RexSessionView>>;
	newBtwLayer(opts: { block: string; cwd: string; snapshotPath: string; prompt?: string }): Promise<RexResult<{ layerId: string; blockId: string | undefined }>>;
	focusLayer(block: string, layerId: string): Promise<RexResult<void>>;
	minimizeLayer(block: string, layerId: string): Promise<RexResult<void>>;
	closeLayer(block: string, layerId: string): Promise<RexResult<void>>;
}

export type RexLayerState = "normal" | "minimized";

export function buildPiCommand(snapshotPath: string, prompt?: string): string[] {
	const command = ["pi", "--session", snapshotPath, "--append-system-prompt", SIDE_SESSION_SYSTEM_NOTE];
	const trimmed = prompt?.trim();
	if (trimmed) command.push("--", trimmed);
	return command;
}

function apiArgs(block: string, method: string, payload?: Record<string, unknown>): string[] {
	const args = ["api", "call", "-s", block, method];
	if (payload !== undefined) args.push(JSON.stringify(payload));
	return args;
}

export function buildSessionViewArgs(block: string): string[] {
	return apiArgs(block, "session.view", {});
}

export function buildNewLayerArgs(
	block: string,
	opts: { cwd: string; snapshotPath: string; prompt?: string },
): string[] {
	const payload = {
		bounds: [...REX_BTW_BOUNDS],
		focus: true,
		layout: {
			block: {
				flavor: "com.superlogical.terminal.shell",
				label: REX_BTW_LABEL,
				options: {
					command: buildPiCommand(opts.snapshotPath, opts.prompt),
					cwd: opts.cwd,
					env: { [CHILD_ENV_KEY]: "1" },
					exit: { on_completion: true },
				},
			},
		},
	};
	return apiArgs(block, "session.new_layer", payload);
}

export function buildSetLayerStateArgs(
	block: string,
	layerId: string,
	state: RexLayerState,
	opts?: { focus?: boolean },
): string[] {
	const payload: Record<string, unknown> = { layer_id: layerId, state };
	// Rex rejects focus with minimized, so focus is only ever sent when returning to normal.
	if (state === "normal" && opts?.focus) payload.focus = true;
	return apiArgs(block, "session.set_layer_state", payload);
}

export function buildCloseLayerArgs(block: string, layerId: string): string[] {
	return apiArgs(block, "session.close_layer", { layer_id: layerId });
}

export function findLayerById(view: RexSessionView, layerId: string): RexViewLayer | undefined {
	for (const window of view.windows ?? []) {
		for (const layer of window.layers ?? []) {
			if (layer.layer_id === layerId) return layer;
		}
	}
	return undefined;
}

export function findFloatingLayerForBlock(view: RexSessionView, block: string): RexViewLayer | undefined {
	for (const window of view.windows ?? []) {
		for (const layer of window.layers ?? []) {
			if (layer.kind === "tiled") continue;
			if ((layer.blocks ?? []).some((layerBlock) => layerBlock.block_id === block)) return layer;
		}
	}
	return undefined;
}

const defaultExec: RexExecFn = (command, args, options) =>
	new Promise((resolve, reject) => {
		execFile(command, args, { timeout: options.timeout }, (error, stdout, stderr) => {
			if (error) {
				// A numeric code is a normal non-zero exit; anything else (ENOENT, timeout kill) rejects.
				if (typeof error.code === "number") {
					resolve({ code: error.code, stdout: String(stdout), stderr: String(stderr) });
				} else {
					reject(error);
				}
				return;
			}
			resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
		});
	});

async function callRex(exec: RexExecFn, args: string[]): Promise<RexResult<Record<string, unknown>>> {
	let result: { code: number; stdout: string; stderr: string };
	try {
		result = await exec("rex", args, { timeout: REX_TIMEOUT_MS });
	} catch {
		return { ok: false, error: "rex not found" };
	}
	if (result.code !== 0) {
		return { ok: false, error: result.stderr.trim() || "rex call failed" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		return { ok: false, error: "unexpected rex response" };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, error: "unexpected rex response" };
	}
	return { ok: true, value: parsed as Record<string, unknown> };
}

export function createRexClient(exec: RexExecFn = defaultExec): RexClient {
	return {
		async view(block: string): Promise<RexResult<RexSessionView>> {
			const result = await callRex(exec, buildSessionViewArgs(block));
			if (!result.ok) return result;
			return { ok: true, value: result.value as unknown as RexSessionView };
		},
		async newBtwLayer(opts): Promise<RexResult<{ layerId: string; blockId: string | undefined }>> {
			const result = await callRex(exec, buildNewLayerArgs(opts.block, opts));
			if (!result.ok) return result;
			const layerId = result.value.layer_id;
			if (typeof layerId !== "string" || layerId.length === 0) {
				return { ok: false, error: "unexpected rex response" };
			}
			const blockIds = result.value.block_ids;
			const firstBlockId = Array.isArray(blockIds) ? blockIds[0] : undefined;
			return { ok: true, value: { layerId, blockId: typeof firstBlockId === "string" ? firstBlockId : undefined } };
		},
		async focusLayer(block: string, layerId: string): Promise<RexResult<void>> {
			const result = await callRex(exec, buildSetLayerStateArgs(block, layerId, "normal", { focus: true }));
			return result.ok ? { ok: true, value: undefined } : result;
		},
		async minimizeLayer(block: string, layerId: string): Promise<RexResult<void>> {
			const result = await callRex(exec, buildSetLayerStateArgs(block, layerId, "minimized"));
			return result.ok ? { ok: true, value: undefined } : result;
		},
		async closeLayer(block: string, layerId: string): Promise<RexResult<void>> {
			const result = await callRex(exec, buildCloseLayerArgs(block, layerId));
			return result.ok ? { ok: true, value: undefined } : result;
		},
	};
}
