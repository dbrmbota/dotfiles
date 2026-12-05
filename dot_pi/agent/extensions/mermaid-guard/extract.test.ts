import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyPath, diffDiagrams, type DiagramBlock, extractDiagrams } from "./extract.ts";

function lines(...rows: string[]): string {
	return rows.join("\n");
}

function block(body: string, index = 1, startLine = 1, unclosed = false): DiagramBlock {
	return { index, startLine, body, unclosed };
}

describe("classifyPath", () => {
	it("maps Markdown extensions case-insensitively and strips an @ prefix", () => {
		for (const path of ["a.md", "a.MD", "a.markdown", "a.mdx", "a.qmd", "@docs/a.Md"]) {
			assert.equal(classifyPath(path), "markdown", path);
		}
	});

	it("maps standalone Mermaid extensions", () => {
		for (const path of ["a.mmd", "a.MERMAID", "@x/a.mermaid"]) {
			assert.equal(classifyPath(path), "mermaid", path);
		}
	});

	it("ignores other extensions", () => {
		for (const path of ["a.ts", "a.json", "a.txt", "a"]) {
			assert.equal(classifyPath(path), undefined, path);
		}
	});
});

describe("extractDiagrams (markdown)", () => {
	it("extracts backtick and tilde fences of three or more characters", () => {
		const content = lines("```mermaid", "flowchart TD", "  A-->B", "```", "", "~~~~mermaid", "pie", "~~~~");
		assert.deepEqual(extractDiagrams("markdown", content), [
			block("flowchart TD\n  A-->B", 1, 1),
			block("pie", 2, 6),
		]);
	});

	it("skips a mermaid fence nested inside a longer outer fence", () => {
		const content = lines("````markdown", "```mermaid", "flowchart TD", "```", "````");
		assert.deepEqual(extractDiagrams("markdown", content), []);
	});

	it("ignores mermaid fences indented four or more spaces", () => {
		assert.deepEqual(extractDiagrams("markdown", lines("    ```mermaid", "    flowchart TD", "    ```")), []);
	});

	it("ignores an opening fence whose info string contains a backtick", () => {
		assert.deepEqual(extractDiagrams("markdown", lines("``` mermaid `x`", "flowchart TD", "```")), []);
	});

	it("matches the mermaid info token case-insensitively and ignores extra tokens", () => {
		assert.deepEqual(extractDiagrams("markdown", lines("```MERMAID theme=dark", "flowchart TD", "```")), [
			block("flowchart TD"),
		]);
	});

	it("ignores info strings that only start with mermaid", () => {
		assert.deepEqual(extractDiagrams("markdown", lines("```mermaid-diff", "flowchart TD", "```")), []);
	});

	it("extracts blockquoted fences and flags a blockquote exit as unclosed", () => {
		const content = lines("> ```mermaid", "> flowchart TD", "> A-->B", "> ```", "", "> ```mermaid", "> pie", "text outside");
		assert.deepEqual(extractDiagrams("markdown", content), [
			block("flowchart TD\nA-->B", 1, 1),
			block("pie", 2, 6, true),
		]);
	});

	it("flags unclosed Mermaid fences at EOF, with and without body text", () => {
		assert.deepEqual(extractDiagrams("markdown", lines("```mermaid", "pie")), [block("pie", 1, 1, true)]);
		assert.deepEqual(extractDiagrams("markdown", "```mermaid"), [block("", 1, 1, true)]);
	});

	it("skips closed empty and whitespace-only Mermaid fences", () => {
		assert.deepEqual(extractDiagrams("markdown", lines("```mermaid", "```", "```mermaid", "   ", "```")), []);
	});

	it("normalizes CRLF and CR line endings with exact 1-based start lines", () => {
		const content = "text\r\n```mermaid\r\npie\r\n```\r\n\rtext\r```mermaid\rflowchart TD\r```";
		assert.deepEqual(extractDiagrams("markdown", content), [
			block("pie", 1, 2),
			block("flowchart TD", 2, 7),
		]);
	});
});

describe("extractDiagrams (standalone mermaid)", () => {
	it("returns the whole trimmed file as one diagram", () => {
		assert.deepEqual(extractDiagrams("mermaid", "\n\nflowchart TD\n  A-->B\n\n"), [block("flowchart TD\n  A-->B")]);
	});

	it("returns no diagrams for a blank file", () => {
		assert.deepEqual(extractDiagrams("mermaid", "  \n\n"), []);
	});

	it("normalizes CRLF line endings", () => {
		assert.deepEqual(extractDiagrams("mermaid", 'pie\r\n  "A" : 1\r\n'), [block('pie\n  "A" : 1')]);
	});
});

describe("diffDiagrams", () => {
	it("skips pre-existing diagrams that are unchanged", () => {
		const diagram = block("pie");
		assert.deepEqual(diffDiagrams([diagram], [diagram]), []);
	});

	it("reports a modified diagram", () => {
		assert.deepEqual(diffDiagrams([block("pie")], [block("pie2", 1, 4)]), [block("pie2", 1, 4)]);
	});

	it("reports a duplicate added diagram with its post-document index and line", () => {
		assert.deepEqual(diffDiagrams([block("pie")], [block("pie", 1, 1), block("pie", 2, 5)]), [block("pie", 2, 5)]);
	});

	it("ignores reordered diagrams", () => {
		assert.deepEqual(diffDiagrams([block("A"), block("B", 2, 5)], [block("B", 1, 1), block("A", 2, 5)]), []);
	});

	it("keys unclosed and closed diagrams separately", () => {
		assert.deepEqual(diffDiagrams([block("pie")], [block("pie", 1, 1, true)]), [block("pie", 1, 1, true)]);
		assert.deepEqual(diffDiagrams([block("pie", 1, 1, true)], [block("pie")]), [block("pie")]);
	});
});
