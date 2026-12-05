import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	buildRexPreviewArgs,
	openMarkdownPreview,
	resolveMarkdownPath,
	validatePreviewTarget,
	type PreviewExecFn,
	type PreviewStatFn,
} from "./preview.ts";

const regularFile: PreviewStatFn = () => ({ isFile: () => true });

function previewOptions(overrides: Partial<Parameters<typeof openMarkdownPreview>[0]> = {}) {
	return {
		rawPath: "docs/a.md",
		cwd: "/proj",
		homeDir: "/home/u",
		block: "blk",
		exec: (async () => ({ code: 0, stderr: "" })) as PreviewExecFn,
		stat: regularFile,
		...overrides,
	};
}

describe("resolveMarkdownPath", () => {
	it("leaves absolute paths unchanged", () => {
		assert.equal(resolveMarkdownPath("/abs/x.md", "/proj", "/home/u"), "/abs/x.md");
	});

	it("resolves relative paths against cwd", () => {
		assert.equal(resolveMarkdownPath("docs/a.md", "/proj", "/home/u"), "/proj/docs/a.md");
	});

	it("expands ~ and ~/ against homeDir", () => {
		assert.equal(resolveMarkdownPath("~", "/proj", "/home/u"), "/home/u");
		assert.equal(resolveMarkdownPath("~/notes/a.md", "/proj", "/home/u"), "/home/u/notes/a.md");
	});

	it("trims surrounding whitespace", () => {
		assert.equal(resolveMarkdownPath("  docs/a.md \n", "/proj", "/home/u"), "/proj/docs/a.md");
	});
});

describe("validatePreviewTarget", () => {
	it("accepts .md, .markdown, and .mdx case-insensitively when statFn reports a file", () => {
		for (const name of ["a.md", "b.markdown", "c.mdx", "D.MD", "E.Markdown", "F.MDX"]) {
			assert.deepEqual(validatePreviewTarget(`/proj/${name}`, regularFile), { ok: true, path: `/proj/${name}` });
		}
	});

	it("rejects non-markdown extensions", () => {
		assert.equal(validatePreviewTarget("/proj/a.txt", regularFile).ok, false);
	});

	it("rejects directories", () => {
		const directory: PreviewStatFn = () => ({ isFile: () => false });
		assert.equal(validatePreviewTarget("/proj/dir.md", directory).ok, false);
	});

	it("rejects missing files", () => {
		const missing: PreviewStatFn = () => {
			throw new Error("ENOENT");
		};
		assert.equal(validatePreviewTarget("/proj/missing.md", missing).ok, false);
	});
});

describe("buildRexPreviewArgs", () => {
	it("builds the exact rex argv with bounds, focus, label, and nvim MarkdownPreview command", () => {
		const args = buildRexPreviewArgs("blk", "/proj/notes.md");
		const payload = {
			bounds: [0.1, 0.1, 0.8, 0.8],
			focus: true,
			layout: {
				block: {
					flavor: "com.superlogical.terminal.shell",
					label: "notes.md",
					options: { command: ["nvim", "-c", "MarkdownPreview", "--", "/proj/notes.md"] },
				},
			},
		};
		assert.deepEqual(args, ["api", "call", "-s", "blk", "session.new_layer", JSON.stringify(payload)]);
	});
});

describe("openMarkdownPreview", () => {
	it("returns an error when REX_BLOCK is missing without calling exec", async () => {
		const calls: string[][] = [];
		const exec: PreviewExecFn = async (_command, args) => {
			calls.push(args);
			return { code: 0, stderr: "" };
		};
		const result = await openMarkdownPreview(previewOptions({ block: undefined, exec }));
		assert.equal(result.ok, false);
		assert.equal(calls.length, 0);
	});

	it("returns an error when target validation fails without calling exec", async () => {
		const calls: string[][] = [];
		const exec: PreviewExecFn = async (_command, args) => {
			calls.push(args);
			return { code: 0, stderr: "" };
		};
		const result = await openMarkdownPreview(previewOptions({ rawPath: "a.txt", exec }));
		assert.equal(result.ok, false);
		assert.equal(calls.length, 0);
	});

	it("returns an error when exec rejects because rex is missing", async () => {
		const exec: PreviewExecFn = async () => {
			throw new Error("spawn rex ENOENT");
		};
		const result = await openMarkdownPreview(previewOptions({ exec }));
		assert.equal(result.ok, false);
	});

	it("propagates trimmed stderr when exec exits nonzero", async () => {
		const exec: PreviewExecFn = async () => ({ code: 1, stderr: "  boom\n" });
		assert.deepEqual(await openMarkdownPreview(previewOptions({ exec })), { ok: false, error: "boom" });
	});

	it("returns the resolved path when exec exits 0 and runs rex with a 5000ms timeout", async () => {
		const calls: { command: string; args: string[]; timeout: number }[] = [];
		const exec: PreviewExecFn = async (command, args, options) => {
			calls.push({ command, args, timeout: options.timeout });
			return { code: 0, stderr: "" };
		};
		const result = await openMarkdownPreview(previewOptions({ exec }));
		assert.deepEqual(result, { ok: true, path: "/proj/docs/a.md" });
		assert.deepEqual(calls, [
			{ command: "rex", args: buildRexPreviewArgs("blk", "/proj/docs/a.md"), timeout: 5000 },
		]);
	});
});
