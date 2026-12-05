/**
 * markdown-preview — pi wiring for the `preview_markdown` tool and `/preview` command.
 *
 * Both entry points call `openMarkdownPreview` from the pi-free `preview.ts`
 * with `ctx.cwd`, `os.homedir()`, `REX_BLOCK`, and `pi.exec`.
 */

import { homedir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { openMarkdownPreview } from "./preview.ts";

export default function (pi: ExtensionAPI): void {
	pi.registerTool({
		name: "preview_markdown",
		label: "Preview Markdown",
		description: "Open a markdown file in a Rex floating window with nvim MarkdownPreview",
		promptSnippet: "Open a markdown file in a Rex floating window with nvim MarkdownPreview (renders Mermaid diagrams)",
		parameters: Type.Object({
			path: Type.String({ description: "Path to the markdown file to open in Rex nvim MarkdownPreview" }),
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
				content: [{ type: "text", text: result.ok ? `Opened ${result.path} in Rex MarkdownPreview` : result.error }],
				details: result,
				isError: !result.ok,
			};
		},
	});

	pi.registerCommand("preview", {
		description: "Open a markdown file in a Rex floating window with nvim MarkdownPreview",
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
			if (result.ok) ctx.ui.notify(`Opened ${result.path} in Rex MarkdownPreview`, "info");
			else ctx.ui.notify(result.error, "error");
		},
	});
}
