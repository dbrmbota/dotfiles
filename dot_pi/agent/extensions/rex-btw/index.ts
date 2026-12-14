/**
 * rex-btw — alt+/ and /btw open or focus a floating side session in Rex;
 * inside that pane (PI_REX_BTW=1) they minimize it back to the parent.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";
import { createRexBtwController, type RexBtwNotifyFn } from "./controller.ts";
import { CHILD_ENV_KEY, createRexClient } from "./rex.ts";
import { createSnapshotFileStore, type SnapshotEntryLike } from "./snapshot.ts";

const TRIGGER_KEY = "alt+/";

export default function (pi: ExtensionAPI): void {
	const isChild = process.env[CHILD_ENV_KEY] === "1";
	let activeCtx: ExtensionContext | undefined;
	let unsubscribe: (() => void) | undefined;

	const notifySelf: RexBtwNotifyFn = (message, level) => {
		activeCtx?.ui.notify(message, level);
	};

	const controller = createRexBtwController({
		rex: createRexClient((command, args, options) => pi.exec(command, args, options)),
		store: createSnapshotFileStore(),
		getBlock: () => process.env.REX_BLOCK,
		getBranch: () =>
			activeCtx === undefined ? [] : (activeCtx.sessionManager.getBranch() as unknown as SnapshotEntryLike[]),
		getLeafId: () => activeCtx?.sessionManager.getLeafId() ?? null,
		getCwd: () => activeCtx?.cwd ?? process.cwd(),
		getParentSession: () => activeCtx?.sessionManager.getSessionFile(),
		notify: notifySelf,
	});

	const trigger = (): void => {
		void (isChild ? controller.minimizeSelf(notifySelf) : controller.openOrFocus());
	};

	const bindTerminalInput = (ctx: ExtensionContext): void => {
		unsubscribe?.();
		unsubscribe = undefined;
		if (!ctx.hasUI) return;
		unsubscribe = ctx.ui.onTerminalInput((data) => {
			if (!matchesKey(data, TRIGGER_KEY)) return undefined;
			if (!isKeyRelease(data) && !isKeyRepeat(data)) void trigger();
			return { consume: true };
		});
	};

	pi.registerCommand("btw", {
		description: "Open a floating side session in Rex (inside that session: minimize it)",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (isChild) {
				await controller.minimizeSelf(notifySelf);
				return;
			}
			const prompt = args.trim();
			await controller.openOrFocus(prompt ? { prompt } : undefined);
		},
	});

	pi.on("session_start", (_event, ctx) => {
		activeCtx = ctx;
		bindTerminalInput(ctx);
	});

	pi.on("session_shutdown", () => {
		unsubscribe?.();
		unsubscribe = undefined;
	});

	if (!isChild) {
		pi.on("session_tree", (_event, ctx) => {
			activeCtx = ctx;
			controller.onSessionReset();
		});

		pi.on("tool_execution_start", (event) => {
			controller.onToolExecutionStart({ toolCallId: event.toolCallId, toolName: event.toolName });
		});

		pi.on("tool_execution_end", (event) => {
			controller.onToolExecutionEnd(event.toolCallId);
		});
	}
}
