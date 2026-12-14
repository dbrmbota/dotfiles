import {
	buildSnapshotJsonl,
	type InFlightToolInfo,
	type SnapshotEntryLike,
	type SnapshotFileStore,
} from "./snapshot.ts";
import { findFloatingLayerForBlock, findLayerById, type RexClient } from "./rex.ts";

export type RexBtwNotifyLevel = "error" | "warning" | "info";
export type RexBtwNotifyFn = (message: string, level?: RexBtwNotifyLevel) => void;

export interface RexBtwActivePane {
	layerId: string;
	blockId?: string;
	snapshotPath: string;
	fingerprint: string;
}

export interface RexBtwControllerDeps {
	rex: RexClient;
	store: SnapshotFileStore;
	getBlock: () => string | undefined;
	getBranch: () => readonly SnapshotEntryLike[];
	getLeafId: () => string | null;
	getCwd: () => string;
	getParentSession?: () => string | undefined;
	notify?: RexBtwNotifyFn;
	snapshotOptions?: {
		now?: () => number;
		sessionId?: string;
		generateId?: (usedIds: ReadonlySet<string>) => string;
	};
}

export interface RexBtwController {
	openOrFocus(opts?: { prompt?: string }): Promise<void>;
	minimizeSelf(notify?: RexBtwNotifyFn): Promise<void>;
	onToolExecutionStart(info: InFlightToolInfo): void;
	onToolExecutionEnd(toolCallId: string): void;
	onSessionReset(): void;
	getActivePane(): RexBtwActivePane | null;
	isBusy(): boolean;
}

export function computeFingerprint(leafId: string | null, inFlightToolIds: Iterable<string>): string {
	return `${leafId ?? "root"}|${[...inFlightToolIds].sort().join(",")}`;
}

const NO_BLOCK_ERROR = "REX_BLOCK is not set: rex-btw needs a Rex terminal";

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function createRexBtwController(deps: RexBtwControllerDeps): RexBtwController {
	const inFlightTools = new Map<string, InFlightToolInfo>();
	let activePane: RexBtwActivePane | null = null;
	let busy = false;

	const notifyError: RexBtwNotifyFn = (message) => deps.notify?.(message, "error");

	async function spawnFresh(block: string, prompt?: string): Promise<void> {
		const cwd = deps.getCwd();
		const leafId = deps.getLeafId();
		const fingerprint = computeFingerprint(leafId, inFlightTools.keys());
		const snapshot = buildSnapshotJsonl({
			cwd,
			branch: deps.getBranch(),
			inFlightTools: new Map(inFlightTools),
			parentSession: deps.getParentSession?.(),
			now: deps.snapshotOptions?.now,
		sessionId: deps.snapshotOptions?.sessionId,
		generateId: deps.snapshotOptions?.generateId,
		});
		const snapshotPath = deps.store.writeSnapshot(snapshot.jsonl);
		const result = await deps.rex.newBtwLayer({ block, cwd, snapshotPath, prompt });
		if (!result.ok) {
			deps.store.unlinkQuietly(snapshotPath);
			notifyError(`rex-btw: failed to open side session: ${result.error}`);
			return;
		}
		activePane = { layerId: result.value.layerId, blockId: result.value.blockId, snapshotPath, fingerprint };
		deps.store.pruneStale();
	}

	async function openOrFocus(opts?: { prompt?: string }): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			const prompt = opts?.prompt?.trim() || undefined;
			const block = deps.getBlock();
			if (!block) {
				notifyError(NO_BLOCK_ERROR);
				return;
			}
			if (activePane !== null) {
				const pane = activePane;
				const viewResult = await deps.rex.view(block);
				if (!viewResult.ok) {
					notifyError(`rex-btw: failed to inspect Rex session: ${viewResult.error}`);
					return;
				}
				const existing = findLayerById(viewResult.value, pane.layerId);
				if (existing !== undefined) {
					const fingerprint = computeFingerprint(deps.getLeafId(), inFlightTools.keys());
					if (prompt === undefined && fingerprint === pane.fingerprint) {
						const focusResult = await deps.rex.focusLayer(block, pane.layerId);
						if (!focusResult.ok) notifyError(`rex-btw: failed to focus side session: ${focusResult.error}`);
						return;
					}
					const closeResult = await deps.rex.closeLayer(block, pane.layerId);
					if (!closeResult.ok) {
						notifyError(`rex-btw: failed to close stale side session: ${closeResult.error}`);
						return;
					}
					deps.store.unlinkQuietly(pane.snapshotPath);
					activePane = null;
				} else {
					// Pane was closed externally: drop its snapshot and spawn fresh below.
					deps.store.unlinkQuietly(pane.snapshotPath);
					activePane = null;
				}
			}
			await spawnFresh(block, prompt);
		} catch (error) {
			notifyError(`rex-btw: failed to open side session: ${errorText(error)}`);
		} finally {
			busy = false;
		}
	}

	async function minimizeSelf(notify?: RexBtwNotifyFn): Promise<void> {
		const notifyFn: RexBtwNotifyFn = notify ?? deps.notify ?? (() => {});
		try {
			const block = deps.getBlock();
			if (!block) {
				notifyFn(NO_BLOCK_ERROR, "error");
				return;
			}
			const viewResult = await deps.rex.view(block);
			if (!viewResult.ok) {
				notifyFn(`rex-btw: failed to inspect Rex session: ${viewResult.error}`, "error");
				return;
			}
			const layer = findFloatingLayerForBlock(viewResult.value, block);
			if (layer === undefined) {
				notifyFn("rex-btw: could not find this session's floating layer", "warning");
				return;
			}
			const result = await deps.rex.minimizeLayer(block, layer.layer_id);
			if (!result.ok) notifyFn(`rex-btw: failed to minimize side session: ${result.error}`, "error");
		} catch (error) {
			notifyFn(`rex-btw: failed to minimize side session: ${errorText(error)}`, "error");
		}
	}

	return {
		openOrFocus,
		minimizeSelf,
		onToolExecutionStart(info: InFlightToolInfo): void {
			inFlightTools.set(info.toolCallId, { toolCallId: info.toolCallId, toolName: info.toolName });
		},
		onToolExecutionEnd(toolCallId: string): void {
			inFlightTools.delete(toolCallId);
		},
		onSessionReset(): void {
			// Keep activePane: the next trigger sees the new leaf, closes the stale layer, and spawns fresh.
			inFlightTools.clear();
		},
		getActivePane(): RexBtwActivePane | null {
			return activePane === null ? null : { ...activePane };
		},
		isBusy(): boolean {
			return busy;
		},
	};
}
