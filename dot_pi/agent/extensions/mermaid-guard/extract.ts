import { extname } from "node:path";

export type FileMode = "markdown" | "mermaid";

export interface DiagramBlock {
	/** 1-based position among the document's diagrams. */
	index: number;
	/** 1-based line of the opening fence; 1 for standalone files. */
	startLine: number;
	/** Trimmed, LF-normalized diagram source. */
	body: string;
	/** True when the Mermaid fence reached EOF or left its blockquote before closing. */
	unclosed: boolean;
}

interface FenceOpener {
	marker: string;
	length: number;
	indent: number;
	info: string;
}

interface OpenFence extends FenceOpener {
	bqDepth: number;
	startLine: number;
	isMermaid: boolean;
	lines: string[];
}

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set([".md", ".markdown", ".mdx", ".qmd"]);
const MERMAID_EXTENSIONS: ReadonlySet<string> = new Set([".mmd", ".mermaid"]);
const BLOCKQUOTE_MARKER = /^[ ]{0,3}>[ ]?/;
const FENCE_OPENER = /^([ ]{0,3})(`{3,}|~{3,})([^\n]*)$/;
const FENCE_CLOSER = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;

export function classifyPath(filePath: string): FileMode | undefined {
	const path = filePath.startsWith("@") ? filePath.slice(1) : filePath;
	const extension = extname(path).toLowerCase();
	if (MARKDOWN_EXTENSIONS.has(extension)) return "markdown";
	if (MERMAID_EXTENSIONS.has(extension)) return "mermaid";
	return undefined;
}

export function extractDiagrams(mode: FileMode, content: string): DiagramBlock[] {
	const normalized = content.replace(/\r\n?/g, "\n");
	return mode === "markdown" ? extractMarkdownDiagrams(normalized) : extractStandaloneDiagram(normalized);
}

export function diffDiagrams(pre: readonly DiagramBlock[], post: readonly DiagramBlock[]): DiagramBlock[] {
	const remaining = new Map<string, number>();
	for (const block of pre) {
		const key = multisetKey(block);
		remaining.set(key, (remaining.get(key) ?? 0) + 1);
	}
	const added: DiagramBlock[] = [];
	for (const block of post) {
		const key = multisetKey(block);
		const count = remaining.get(key) ?? 0;
		if (count > 0) remaining.set(key, count - 1);
		else added.push(block);
	}
	return added;
}

function extractMarkdownDiagrams(content: string): DiagramBlock[] {
	const blocks: DiagramBlock[] = [];
	let openFence: OpenFence | undefined;
	for (const [offset, line] of content.split("\n").entries()) {
		if (openFence) {
			const { bqDepth, text } = splitBlockquote(line, openFence.bqDepth);
			if (bqDepth === openFence.bqDepth) {
				if (isFenceCloser(text, openFence)) {
					emitMermaidBlock(openFence, false, blocks);
					openFence = undefined;
				} else {
					openFence.lines.push(stripIndent(text, openFence.indent));
				}
				continue;
			}
			emitMermaidBlock(openFence, true, blocks);
			openFence = undefined;
		}
		const outside = splitBlockquote(line);
		const opener = parseFenceOpener(outside.text);
		if (opener) {
			openFence = {
				...opener,
				bqDepth: outside.bqDepth,
				startLine: offset + 1,
				isMermaid: isMermaidInfo(opener.info),
				lines: [],
			};
		}
	}
	if (openFence) emitMermaidBlock(openFence, true, blocks);
	return blocks;
}

function extractStandaloneDiagram(content: string): DiagramBlock[] {
	const body = content.trim();
	return body === "" ? [] : [{ index: 1, startLine: 1, body, unclosed: false }];
}

function emitMermaidBlock(fence: OpenFence, unclosed: boolean, blocks: DiagramBlock[]): void {
	if (!fence.isMermaid) return;
	const body = fence.lines.join("\n").trim();
	if (body === "" && !unclosed) return;
	blocks.push({ index: blocks.length + 1, startLine: fence.startLine, body, unclosed });
}

function splitBlockquote(line: string, maxDepth = Number.POSITIVE_INFINITY): { bqDepth: number; text: string } {
	let text = line;
	let bqDepth = 0;
	while (bqDepth < maxDepth) {
		const marker = BLOCKQUOTE_MARKER.exec(text);
		if (!marker) break;
		text = text.slice(marker[0].length);
		bqDepth += 1;
	}
	return { bqDepth, text };
}

function parseFenceOpener(text: string): FenceOpener | undefined {
	const match = FENCE_OPENER.exec(text);
	if (!match) return undefined;
	const [, indent = "", fence = "", info = ""] = match;
	if (fence.startsWith("`") && info.includes("`")) return undefined;
	return { marker: fence[0] ?? "", length: fence.length, indent: indent.length, info };
}

function isMermaidInfo(info: string): boolean {
	const [firstToken = ""] = info.trim().split(/\s+/);
	return firstToken.toLowerCase() === "mermaid";
}

function isFenceCloser(text: string, openFence: OpenFence): boolean {
	const fence = FENCE_CLOSER.exec(text)?.[1] ?? "";
	return fence[0] === openFence.marker && fence.length >= openFence.length;
}

function stripIndent(text: string, indent: number): string {
	let spaces = 0;
	while (spaces < indent && text[spaces] === " ") spaces += 1;
	return text.slice(spaces);
}

function multisetKey(block: DiagramBlock): string {
	return (block.unclosed ? "U:" : "C:") + block.body;
}
