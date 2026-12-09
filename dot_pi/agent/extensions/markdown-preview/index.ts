/**
 * markdown-preview — pi wiring for `preview_markdown`, `/preview`, and the
 * `markdown-preview:probe` / `markdown-preview:open` event bus channels.
 */

import { homedir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	MARKDOWN_PREVIEW_OPEN_EVENT,
	MARKDOWN_PREVIEW_PROBE_EVENT,
	handlePreviewOpen,
	handlePreviewProbe,
	openMarkdownPreview,
} from "./preview.ts";

export default function (pi: ExtensionAPI): void {
	pi.events.on(MARKDOWN_PREVIEW_PROBE_EVENT, (data) =>
		handlePreviewProbe(data, () => Boolean(process.env.REX_BLOCK)),
	);

	pi.events.on(MARKDOWN_PREVIEW_OPEN_EVENT, (data) =>
		handlePreviewOpen(data, (rawPath, cwd) =>
			openMarkdownPreview({
				rawPath,
				cwd: cwd ?? process.cwd(),
				homeDir: homedir(),
				block: process.env.REX_BLOCK,
				exec: (command, args, options) => pi.exec(command, args, options),
			}),
		),
	);

	pi.registerTool({
		name: "preview_markdown",
		label: "Preview Markdown",
		description: "Open a markdown file in a Rex floating window with mdd",
		promptSnippet: "Open a markdown file in a Rex floating window with mdd (renders Mermaid diagrams)",
		parameters: Type.Object({
			path: Type.String({ description: "Path to the markdown file to open in Rex with mdd" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = await openMarkdownPreview({
				rawPath: params.path,
				cwd: ctx.cwd,
				homeDir: homedir(),
				block: process.env.REX_BLOCK,
				exec: (command, args, options) => pi.exec(command, args, options),
			});
			return {
				content: [{ type: "text", text: result.ok ? `Opened ${result.path} in Rex with mdd` : result.error }],
				details: result,
				isError: !result.ok,
			};
		},
	});

	pi.registerCommand("preview", {
		description: "Open a markdown file in a Rex floating window with mdd",
		handler: async (args, ctx) => {
			const rawPath = args.trim();
			if (rawPath === "") {
				ctx.ui.notify("Usage: /preview <path>", "info");
				return;
			}
			const result = await openMarkdownPreview({
				rawPath,
				cwd: ctx.cwd,
				homeDir: homedir(),
				block: process.env.REX_BLOCK,
				exec: (command, args, options) => pi.exec(command, args, options),
			});
			if (result.ok) ctx.ui.notify(`Opened ${result.path} in Rex with mdd`, "info");
			else ctx.ui.notify(result.error, "error");
		},
	});
}
