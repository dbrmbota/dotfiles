import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	MARKDOWN_PREVIEW_OPEN_EVENT,
	MARKDOWN_PREVIEW_PROBE_EVENT,
	buildRexPreviewArgs,
	handlePreviewOpen,
	handlePreviewProbe,
	openMarkdownPreview,
	resolveMarkdownPath,
	validatePreviewTarget,
	type PreviewExecFn,
	type PreviewResult,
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
	it("builds the exact rex argv with bounds, focus, label, and mdd command", () => {
		const args = buildRexPreviewArgs("blk", "/proj/notes.md");
		const payload = {
			bounds: [0.05, 0.075, 0.9, 0.85],
			focus: true,
			layout: {
				block: {
					flavor: "com.superlogical.terminal.shell",
					label: "notes.md",
					options: { command: ["mdd", "--", "/proj/notes.md"] },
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

describe("handlePreviewProbe", () => {
	it("uses the expected bus event name", () => {
		assert.equal(MARKDOWN_PREVIEW_PROBE_EVENT, "markdown-preview:probe");
	});

	it("sets available to true or false based on canPreview", () => {
		const yes = { available: false };
		handlePreviewProbe(yes, () => true);
		assert.equal(yes.available, true);

		const no = { available: false };
		handlePreviewProbe(no, () => false);
		assert.equal(no.available, false);
	});

	it("preserves an existing available=true value", () => {
		const req = { available: true };
		handlePreviewProbe(req, () => false);
		assert.equal(req.available, true);
	});

	it("ignores malformed payloads without throwing", () => {
		for (const bad of [null, undefined, "probe", 42, [], {}, { available: "yes" }]) {
			handlePreviewProbe(bad, () => true);
		}
	});
});

describe("handlePreviewOpen", () => {
	it("uses the expected bus event name", () => {
		assert.equal(MARKDOWN_PREVIEW_OPEN_EVENT, "markdown-preview:open");
	});

	it("claims handled synchronously, forwards path and cwd, and resolves ok=true", async () => {
		const seen: Array<{ rawPath: string; cwd?: string }> = [];
		let release!: (result: PreviewResult) => void;
		const pending = new Promise<PreviewResult>((resolve) => {
			release = resolve;
		});
		const resolved: PreviewResult[] = [];
		const req = {
			path: "docs/a.md",
			cwd: "/proj",
			handled: false,
			resolve: (result: PreviewResult) => resolved.push(result),
		};

		handlePreviewOpen(req, (rawPath, cwd) => {
			seen.push({ rawPath, cwd });
			return pending;
		});

		assert.equal(req.handled, true);
		assert.deepEqual(seen, [{ rawPath: "docs/a.md", cwd: "/proj" }]);
		assert.equal(resolved.length, 0);

		release({ ok: true, path: "/proj/docs/a.md" });
		await Promise.resolve();
		await Promise.resolve();
		assert.deepEqual(resolved, [{ ok: true, path: "/proj/docs/a.md" }]);
	});

	it("forwards ok=false results to resolve", async () => {
		let resolved: PreviewResult | undefined;
		const req = {
			path: "bad.txt",
			handled: false,
			resolve: (result: PreviewResult) => {
				resolved = result;
			},
		};

		handlePreviewOpen(req, async () => ({ ok: false, error: "not a markdown file" }));
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(resolved, { ok: false, error: "not a markdown file" });
	});

	it("skips already-handled requests without invoking open or resolve", () => {
		let called = 0;
		const req = {
			path: "docs/a.md",
			handled: true,
			resolve: () => {
				called += 1;
			},
		};

		handlePreviewOpen(req, async () => {
			called += 1;
			return { ok: true, path: "docs/a.md" };
		});

		assert.equal(called, 0);
	});

	it("catches unexpected rejections from open and resolves ok=false", async () => {
		let resolved: PreviewResult | undefined;
		const req = {
			path: "docs/a.md",
			handled: false,
			resolve: (result: PreviewResult) => {
				resolved = result;
			},
		};

		handlePreviewOpen(req, async () => {
			throw new Error("unexpected boom");
		});
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(resolved, { ok: false, error: "unexpected boom" });
	});

	it("ignores malformed payloads without invoking open", () => {
		let called = 0;
		const badPayloads: unknown[] = [
			null,
			undefined,
			"open",
			{},
			{ path: 123, handled: false, resolve: () => {} },
			{ path: "a.md", handled: "false", resolve: () => {} },
			{ path: "a.md", handled: false, resolve: "not-a-fn" },
			{ path: "a.md", cwd: 123, handled: false, resolve: () => {} },
		];
		for (const bad of badPayloads) {
			handlePreviewOpen(bad, async () => {
				called += 1;
				return { ok: true, path: "a.md" };
			});
		}
		assert.equal(called, 0);
	});
});
