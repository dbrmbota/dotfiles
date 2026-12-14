import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export const SNAPSHOT_DIR = "/tmp/pi-rex-btw";
export const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SIDE_SESSION_SYSTEM_NOTE =
	"You are in a temporary side session (btw) cloned from a snapshot of the parent session at one point in time. The parent session continues independently: work here does not sync back to it, and the parent may since have moved on. Tool calls marked as pending in the parent were not completed for this snapshot — do not retry or assume their results; answer using the visible context and say what you cannot know. Keep the answer focused on the side question.";

export interface SnapshotEntryLike {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
	customType?: string;
	firstKeptEntryId?: string;
	targetId?: string;
	message?: {
		role: string;
		content?: unknown;
		toolCallId?: string;
		toolName?: string;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

export interface InFlightToolInfo {
	toolCallId: string;
	toolName: string;
}

export interface BuildSnapshotOptions {
	cwd: string;
	branch: readonly SnapshotEntryLike[];
	inFlightTools: ReadonlyMap<string, InFlightToolInfo>;
	parentSession?: string;
	now?: () => number;
	sessionId?: string;
	generateId?: (usedIds: ReadonlySet<string>) => string;
}

export interface SnapshotBuildResult {
	jsonl: string;
	pendingToolCallIds: string[];
	leafId: string | null;
}

export interface SnapshotFileStore {
	writeSnapshot(jsonl: string): string;
	unlinkQuietly(path: string): void;
	pruneStale(maxAgeMs?: number): void;
}

const STRIPPED_CUSTOM_TYPES = new Set(["active-agent", "agent-grants"]);
const PENDING_EXECUTING_TEXT = "[Pending in parent session — currently executing or awaiting user input]";
const PENDING_QUEUED_TEXT = "[Pending in parent session — queued, not yet executed]";

export function buildSnapshotJsonl(opts: BuildSnapshotOptions): SnapshotBuildResult {
	const nowMs = (opts.now ?? Date.now)();
	const timestamp = new Date(nowMs).toISOString();
	const { branch } = opts;

	const strippedIds = new Set<string>();
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType !== undefined && STRIPPED_CUSTOM_TYPES.has(entry.customType)) {
			strippedIds.add(entry.id);
		}
	}
	// Orphaned labels/edits must go too, including ones targeting an already-stripped orphan.
	let expanded = true;
	while (expanded) {
		expanded = false;
		for (const entry of branch) {
			if (strippedIds.has(entry.id)) continue;
			if ((entry.type === "label" || entry.type === "context_edit") && entry.targetId !== undefined && strippedIds.has(entry.targetId)) {
				strippedIds.add(entry.id);
				expanded = true;
			}
		}
	}
	const kept = branch.filter((entry) => !strippedIds.has(entry.id));
	const keptIds = new Set(kept.map((entry) => entry.id));
	const originalIndexById = new Map(branch.map((entry, index) => [entry.id, index]));

	const remapFirstKept = (entry: SnapshotEntryLike): string | undefined => {
		const firstKept = entry.firstKeptEntryId;
		if (typeof firstKept !== "string" || !strippedIds.has(firstKept)) return firstKept;
		const strippedIndex = originalIndexById.get(firstKept);
		const compactionIndex = originalIndexById.get(entry.id);
		if (strippedIndex === undefined) return entry.id;
		const upper = compactionIndex ?? branch.length;
		const candidate = branch.slice(strippedIndex + 1, upper).find((candidateEntry) => keptIds.has(candidateEntry.id));
		return candidate ? candidate.id : entry.id;
	};

	const outEntries: SnapshotEntryLike[] = [];
	let prevId: string | null = null;
	for (const entry of kept) {
		const copy: SnapshotEntryLike = { ...entry, parentId: prevId };
		if (entry.type === "compaction") {
			const remapped = remapFirstKept(entry);
			if (remapped !== undefined) copy.firstKeptEntryId = remapped;
		}
		outEntries.push(copy);
		prevId = entry.id;
	}

	const answered = new Set<string>();
	for (const entry of kept) {
		if (entry.type === "message" && entry.message?.role === "toolResult" && typeof entry.message.toolCallId === "string") {
			answered.add(entry.message.toolCallId);
		}
	}

	interface PendingCall { toolCallId: string; toolName: string; executing: boolean }
	const pending: PendingCall[] = [];
	const seenPending = new Set<string>();
	for (const entry of kept) {
		if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
		const content = entry.message.content;
		if (!Array.isArray(content)) continue;
		for (const block of content as Array<Record<string, unknown>>) {
			if (block === null || typeof block !== "object" || block.type !== "toolCall") continue;
			const rawId = typeof block.id === "string" ? block.id : typeof block.toolCallId === "string" ? block.toolCallId : undefined;
			if (rawId === undefined || answered.has(rawId) || seenPending.has(rawId)) continue;
			seenPending.add(rawId);
			const inFlight = opts.inFlightTools.get(rawId);
			const rawName = typeof block.name === "string" ? block.name : typeof block.toolName === "string" ? block.toolName : undefined;
			pending.push({
				toolCallId: rawId,
				toolName: rawName ?? inFlight?.toolName ?? "unknown",
				executing: inFlight !== undefined,
			});
		}
	}

	const usedIds = new Set<string>([...keptIds, ...pending.map((call) => call.toolCallId)]);
	const generateId = opts.generateId ?? (() => randomUUID().slice(0, 8));
	const pendingToolCallIds: string[] = [];
	for (const call of pending) {
		const id = generateId(usedIds);
		usedIds.add(id);
		pendingToolCallIds.push(call.toolCallId);
		outEntries.push({
			type: "message",
			id,
			parentId: prevId,
			timestamp,
			message: {
				role: "toolResult",
				toolCallId: call.toolCallId,
				toolName: call.toolName,
				content: [{ type: "text", text: call.executing ? PENDING_EXECUTING_TEXT : PENDING_QUEUED_TEXT }],
				isError: false,
				timestamp: nowMs,
			},
		});
		prevId = id;
	}

	const header: Record<string, unknown> = {
		type: "session",
		version: 3,
		id: opts.sessionId ?? randomUUID(),
		timestamp,
		cwd: opts.cwd,
	};
	if (opts.parentSession !== undefined) header.parentSession = opts.parentSession;

	const jsonl = [header, ...outEntries].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
	return { jsonl, pendingToolCallIds, leafId: prevId };
}

export function createSnapshotFileStore(dir: string = SNAPSHOT_DIR, now: () => number = Date.now): SnapshotFileStore {
	return {
		writeSnapshot(jsonl: string): string {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const path = join(dir, `snapshot-${now()}-${randomUUID()}.jsonl`);
			writeFileSync(path, jsonl, { mode: 0o600, flag: "wx" });
			return path;
		},
		unlinkQuietly(path: string): void {
			try {
				unlinkSync(path);
			} catch {
				// Already gone (or never existed): cleanup is best-effort.
			}
		},
		pruneStale(maxAgeMs: number = SNAPSHOT_MAX_AGE_MS): void {
			let names: string[];
			try {
				names = readdirSync(dir);
			} catch {
				return;
			}
			const cutoff = now();
			for (const name of names) {
				if (!name.endsWith(".jsonl")) continue;
				const path = join(dir, name);
				try {
					const stat = statSync(path);
					if (!stat.isFile()) continue;
					if (cutoff - stat.mtimeMs > maxAgeMs) unlinkSync(path);
				} catch {
					// Vanished between listing and stat: not an error.
				}
			}
		},
	};
}
