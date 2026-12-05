/**
 * Pure comment analysis for the comment-cop extension. Ports the why-only
 * checker from the comment-cop gist, with doc-tag, Python docstring, and
 * quote-aware refinements. It does no I/O.
 */
import { basename, extname } from "node:path";

/** Pre-diff Python classification of a line: a docstring line or a multiline string line. */
export type PythonLineContext = "docstring" | "string";

/**
 * One added line. `group` separates hunks and tool-call edits so they never merge.
 * Optional `pythonContext` and `todoExempt` carry pre-diff classification from full input text.
 * `unchanged` marks a line whose trimmed text already exists in the old text. Unchanged code
 * counts only between new prose lines, and unchanged lines never produce findings.
 */
export interface AddedLine {
	path: string;
	number: number;
	text: string;
	group: number;
	pythonContext?: PythonLineContext;
	todoExempt?: boolean;
	unchanged?: boolean;
}

/** One policy violation on an added line. */
export interface Finding {
	path: string;
	number: number;
	rule: string;
	text: string;
}

/** One `oldText`/`newText` replacement from an `edit` tool call. */
export interface EditReplacement {
	oldText: string;
	newText: string;
}

/** A normalized `edit` tool input. */
export interface EditInput {
	path: string;
	edits: EditReplacement[];
}

/** Finding count per {@link fingerprint}, recorded before a turn starts. */
export type Baseline = Map<string, number>;

export const POLICY =
	"Comments explain only non-obvious decisions, constraints, safety invariants, or workarounds. " +
	"Do not narrate what code does or record change history; git holds history. Keep comments to " +
	"one or two tight lines unless a longer explanation is genuinely necessary. Contiguous " +
	"multi-line TODO/FIXME blocks are exempt.";

type CommentMarker = "//" | "#" | "--";

const SLASH_EXTENSIONS = new Set([
	".go", ".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".java", ".rs",
	".c", ".h", ".hpp", ".cpp", ".cc", ".proto", ".kt", ".swift", ".scala", ".dart",
]);
const HASH_EXTENSIONS = new Set([
	".py", ".pyi", ".sh", ".bash", ".zsh", ".yaml", ".yml", ".tf", ".tfvars",
	".toml", ".rb", ".mk", ".pl", ".ps1", ".conf", ".cfg",
]);
const DASH_EXTENSIONS = new Set([".sql", ".lua", ".hs"]);
const HASH_BASENAMES = new Set(["Makefile", "Dockerfile", "Justfile", "Vagrantfile"]);

const CHANGE_HISTORY =
	/\b(previously|used to|no longer (?:needed|used|required|exists|applies)|we (?:removed|added|changed|moved|renamed|dropped|switched)|removed (?:in favor|because)|renamed (?:from|to)|replaced by|this (?:was|used to)|has been (?:removed|moved|renamed|replaced))\b/i;
const NARRATION =
	/^(?:(?:this|the|these|those)\s+.{0,60}\s+(?:is|are|does|do|will|contains|returns|sets|gets|creates|updates|deletes|loops|iterates|checks|verifies|loads|stores|writes|reads|calls|uses|handles|initializes|converts|parses|builds|starts|stops|opens|closes)|(?:set|get|create|update|delete|return|loop|iterate|check|verify|load|save|store|call|add|remove|initialize|convert|parse|build|handle|run|start|stop|open|close|write|read)\b)/i;
const WHY =
	/\b(because|otherwise|unless|until|to (?:avoid|prevent|preserve|ensure|keep)|must|cannot|can't|required|invariant|race|deadlock|data loss|durab(?:le|ility)|compatibility|security|atomic(?:ity|ally)?|workaround)\b/i;
const EXEMPT =
	/^(?:!|todo\b|fixme\b|hack\b|xxx\b|spdx-|copyright\b|license\b|code generated\b|go:|nolint\b|nosec\b|noqa\b|type:\s*ignore\b|eslint\b|prettier\b|shellcheck\b|yamllint\b|hadolint\b|pragma\b|fmt:|line\b|sourceMappingURL=|region\b|endregion\b|cspell\b)/i;
const TODO_LINE = /^(?:todo|fixme)\b/i;
const COMMENTED_CODE = /^\s*(?:\S+\s*[:=]|-\s|[{}[\]])/;
const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const DOC_TAG =
	/^[@\\](?:param|arg|argument|tparam|template|typeParam|type|typedef|property|prop|return|returns|retval|throws|throw|exception|deprecated|see|since|default|override|readonly|pre|post|field|class|overload|generic)(?=\s|\{|\[|$)/i;
const SPHINX_TAG =
	/^:(?:param|parameter|arg|argument|key|keyword|type|return|returns|rtype|raises|raise|except|exception|var|ivar|cvar|vartype)(?:\s+[^:]+)?:\s*/i;
const GOOGLE_SECTION =
	/^(?:Args|Arguments|Parameters|Params|Keyword Args|Keyword Arguments|Other Parameters|Returns|Return|Yields|Yield|Raises|Raise|Throws|Attributes|Methods|Receives|Warns):\s*$/i;
const NUMPY_SECTION =
	/^(?:Parameters|Other Parameters|Returns|Yields|Receives|Raises|Warns|Attributes|Methods)\s*$/i;
const NUMPY_UNDERLINE = /^-{3,}\s*$/;
const NUMPY_PARAM = /^\S+(?:,\s*\S+)*\s*(?::|$)/;

/**
 * The comment marker for `filePath`, or `undefined` when its comments are not
 * checked. The basename is matched first, then the extension.
 */
export function markerFor(filePath: string): CommentMarker | undefined {
	if (HASH_BASENAMES.has(basename(filePath))) return "#";
	const extension = extname(filePath).toLowerCase();
	if (SLASH_EXTENSIONS.has(extension)) return "//";
	if (HASH_EXTENSIONS.has(extension)) return "#";
	if (DASH_EXTENSIONS.has(extension)) return "--";
	return undefined;
}

/** Whether `filePath` is a Python source file (`.py` or `.pyi`). */
export function isPythonPath(filePath: string): boolean {
	const extension = extname(filePath).toLowerCase();
	return extension === ".py" || extension === ".pyi";
}

/**
 * Classify each line of a Python snippet. A docstring is a standalone
 * triple-quoted statement with only an optional `# comment` after it. A string
 * is a multiline data string. Code and lines of a candidate docstring that never
 * closed are `undefined`. The result has one entry per input line.
 */
export function classifyPythonLines(lines: string[]): (PythonLineContext | undefined)[] {
	const result: (PythonLineContext | undefined)[] = lines.map(() => undefined);
	let mode: "none" | "string" | "candidate" = "none";
	let delimiter = "";
	let candidate: number[] = [];
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (mode === "string") {
			result[index] = "string";
			const close = closingTripleQuote(line, delimiter);
			if (close !== undefined) {
				mode = "none";
				const reopen = unclosedTripleQuote(line.slice(close));
				if (reopen !== undefined) {
					mode = "string";
					delimiter = reopen;
				}
			}
			continue;
		}
		if (mode === "candidate") {
			const close = closingTripleQuote(line, delimiter);
			if (close === undefined) {
				candidate.push(index);
				continue;
			}
			const rest = line.slice(close);
			const context: PythonLineContext = /^\s*(?:#.*)?$/.test(rest) ? "docstring" : "string";
			for (const member of [...candidate, index]) result[member] = context;
			candidate = [];
			mode = "none";
			if (context === "string") {
				const reopen = unclosedTripleQuote(rest);
				if (reopen !== undefined) {
					mode = "string";
					delimiter = reopen;
				}
			}
			continue;
		}
		const opener = /^[rRuU]?("""|''')/.exec(line.trimStart());
		if (opener !== null) {
			const openDelimiter = opener[1];
			const rest = line.trimStart().slice(opener[0].length);
			const close = closingTripleQuote(rest, openDelimiter);
			if (close === undefined) {
				mode = "candidate";
				delimiter = openDelimiter;
				candidate = [index];
				continue;
			}
			const after = rest.slice(close);
			if (/^\s*(?:#.*)?$/.test(after)) {
				result[index] = "docstring";
				continue;
			}
			const reopen = unclosedTripleQuote(after);
			if (reopen !== undefined) {
				mode = "string";
				delimiter = reopen;
			}
			continue;
		}
		const open = unclosedTripleQuote(line);
		if (open !== undefined) {
			mode = "string";
			delimiter = open;
		}
	}
	return result;
}

/**
 * Find policy violations in added lines. Lines are grouped by path and then by
 * `group`, so each hunk or edit is checked on its own. Findings are unique per
 * path, line number, and rule. Paths without a marker are skipped.
 */
export function analyze(lines: AddedLine[]): Finding[] {
	const byPath = new Map<string, AddedLine[]>();
	for (const line of lines) {
		const pathLines = byPath.get(line.path);
		if (pathLines === undefined) byPath.set(line.path, [line]);
		else pathLines.push(line);
	}
	const findings: Finding[] = [];
	for (const [path, pathLines] of byPath) {
		const marker = markerFor(path);
		if (marker === undefined) continue;
		const byGroup = new Map<number, AddedLine[]>();
		for (const line of pathLines) {
			const group = byGroup.get(line.group);
			if (group === undefined) byGroup.set(line.group, [line]);
			else group.push(line);
		}
		for (const group of byGroup.values()) {
			findings.push(...analyzeGroup(marker, attachMissingPythonContext(path, group)));
		}
	}
	return deduplicate(findings);
}

/** Each hunk gets its own group. Deleted files (`+++ /dev/null`) produce no lines. */
export function parseGitDiff(diff: string): AddedLine[] {
	const lines: AddedLine[] = [];
	let path = "";
	let number = 1;
	let group = 0;
	for (const raw of diff.split("\n")) {
		if (raw.startsWith("+++ ")) {
			const header = raw.slice(4);
			path = header === "/dev/null" ? "" : header;
			continue;
		}
		const match = HUNK.exec(raw);
		if (match) {
			number = Number(match[1]);
			group += 1;
			continue;
		}
		if (!path) continue;
		if (raw.startsWith("+") && !raw.startsWith("+++")) {
			lines.push({ path, number, text: raw.slice(1), group });
			number += 1;
		} else if (raw.startsWith(" ")) {
			number += 1;
		}
	}
	return lines;
}

/**
 * Normalize an `edit` tool input into a path and replacement list. Accepts the
 * array form `{ path, edits: [{ oldText, newText }] }`, a single-object `edits`,
 * a JSON-string `edits`, and the legacy `{ path, oldText, newText }`. Returns
 * `undefined` when the input has no usable path or replacement.
 */
export function normalizeEditInput(input: unknown): EditInput | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const path: unknown = Reflect.get(input, "path");
	if (typeof path !== "string") return undefined;
	let edits: unknown = Reflect.get(input, "edits");
	if (typeof edits === "string") {
		try {
			edits = JSON.parse(edits);
		} catch {
			return undefined;
		}
	}
	const items: unknown[] = Array.isArray(edits) ? edits : edits === undefined ? [input] : [edits];
	const replacements: EditReplacement[] = [];
	for (const item of items) {
		if (typeof item !== "object" || item === null) continue;
		const oldText: unknown = Reflect.get(item, "oldText");
		const newText: unknown = Reflect.get(item, "newText");
		if (typeof oldText === "string" && typeof newText === "string") {
			replacements.push({ oldText, newText });
		}
	}
	return replacements.length > 0 ? { path, edits: replacements } : undefined;
}

/**
 * Added lines from the `newText` of each replacement. Lines whose trimmed text
 * already appears in that replacement's `oldText` are kept and marked `unchanged`. Each replacement
 * gets its own group, numbered from 1, so disjoint edits never merge. Python
 * files and multi-line TODO/FIXME blocks are classified before the subtraction.
 */
export function extractEditAddedLines(filePath: string, edits: EditReplacement[]): AddedLine[] {
	return edits.flatMap((edit, index) =>
		newAddedLines(
			filePath,
			edit.newText,
			new Set(edit.oldText.split("\n").map((line) => line.trim())),
			index + 1,
		),
	);
}

/**
 * Added lines from a `write` tool content. Lines whose trimmed text already
 * appears in `existingContent` are kept and marked `unchanged`. With no existing content, every
 * line counts. All lines share one group. Python files and multi-line TODO/FIXME
 * blocks are classified before the subtraction.
 */
export function extractWriteAddedLines(
	filePath: string,
	content: string,
	existingContent?: string,
): AddedLine[] {
	const existing = new Set((existingContent ?? "").split("\n").map((line) => line.trim()));
	return newAddedLines(filePath, content, existing, 1);
}

/**
 * Key that identifies a finding across turns. It ignores the line number and
 * normalizes whitespace and case in the text.
 */
export function fingerprint(finding: Finding): string {
	const normalized = finding.text.split(/\s+/).join(" ").trim().toLowerCase();
	return `${finding.path}\0${finding.rule}\0${normalized}`;
}

/** Count findings per {@link fingerprint}. The result is the baseline for {@link subtractBaseline}. */
export function buildBaseline(findings: Finding[]): Baseline {
	const baseline: Baseline = new Map();
	for (const finding of findings) {
		const key = fingerprint(finding);
		baseline.set(key, (baseline.get(key) ?? 0) + 1);
	}
	return baseline;
}

/**
 * Findings in `current` that are not covered by `baseline`. Matching is a
 * multiset: each baseline count absorbs one matching finding. Neither input is changed.
 */
export function subtractBaseline(current: Finding[], baseline: Baseline): Finding[] {
	const remaining = new Map(baseline);
	return current.filter((finding) => {
		const key = fingerprint(finding);
		const count = remaining.get(key) ?? 0;
		if (count > 0) {
			remaining.set(key, count - 1);
			return false;
		}
		return true;
	});
}

/**
 * The message shown to the model: up to `limit` findings, the policy, and a
 * request to fix and retry. Findings beyond the limit are counted.
 */
export function formatFindings(findings: Finding[], limit = 8): string {
	const details = findings
		.slice(0, limit)
		.map((finding) => `${finding.path}:${finding.number} [${finding.rule}] ${JSON.stringify(finding.text)}`)
		.join("; ");
	const more = findings.length > limit ? `; and ${findings.length - limit} more` : "";
	return `comment-cop: ${details}${more}. ${POLICY} Remove or tighten these comments, then retry.`;
}

function newAddedLines(
	filePath: string,
	text: string,
	removed: Set<string>,
	group: number,
): AddedLine[] {
	const texts = text.split("\n");
	const contexts = isPythonPath(filePath) ? classifyPythonLines(texts) : [];
	const marker = markerFor(filePath);
	const todoFlags: boolean[] = marker === undefined ? [] : classifyTodoLines(texts, marker, contexts);
	const lines: AddedLine[] = [];
	texts.forEach((line, index) => {
		const added: AddedLine = { path: filePath, number: index + 1, text: line, group };
		if (removed.has(line.trim())) added.unchanged = true;
		const pythonContext = contexts[index];
		if (pythonContext !== undefined) added.pythonContext = pythonContext;
		if (todoFlags[index]) added.todoExempt = true;
		lines.push(added);
	});
	return lines;
}

function classifyTodoLines(
	lines: string[],
	marker: CommentMarker,
	pythonContexts: (PythonLineContext | undefined)[],
): boolean[] {
	let inTodo = false;
	return lines.map((line, index) => {
		const context = pythonContexts[index];
		if (context === "string") {
			inTodo = false;
			return false;
		}
		const body = context === "docstring" ? docstringBody(line) : commentBody(line, marker);
		if (body === undefined || body === "") {
			inTodo = false;
			return false;
		}
		if (inTodo || TODO_LINE.test(body)) {
			inTodo = true;
			return true;
		}
		return false;
	});
}

function attachMissingPythonContext(path: string, lines: AddedLine[]): AddedLine[] {
	if (!isPythonPath(path) || lines.some((line) => line.pythonContext !== undefined)) return lines;
	const contexts = classifyPythonLines(lines.map((line) => line.text));
	return lines.map((line, index) => {
		const pythonContext = contexts[index];
		return pythonContext === undefined ? line : { ...line, pythonContext };
	});
}

function pythonSectionLineNumbers(lines: AddedLine[]): Set<number> {
	const numbers = new Set<number>();
	let section: "none" | "google" | "numpy" = "none";
	let sectionIndent = 0;
	let afterBlank = false;
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		const contiguous = index > 0 && lines[index - 1].number + 1 === line.number;
		if (line.pythonContext !== "docstring" || !contiguous) section = "none";
		if (line.pythonContext !== "docstring") continue;
		const trimmed = line.text.trim();
		if (trimmed === "") {
			if (section !== "none") numbers.add(line.number);
			afterBlank = true;
			continue;
		}
		const indent = line.text.search(/\S/);
		const next = lines[index + 1];
		const underlineNext =
			next !== undefined &&
			next.number === line.number + 1 &&
			next.pythonContext === "docstring" &&
			NUMPY_UNDERLINE.test(next.text.trim());
		if (section !== "none" && indent > sectionIndent) {
			numbers.add(line.number);
			afterBlank = false;
			continue;
		}
		if (
			section === "numpy" &&
			indent <= sectionIndent &&
			!underlineNext &&
			(!afterBlank || NUMPY_PARAM.test(trimmed))
		) {
			numbers.add(line.number);
			afterBlank = false;
			continue;
		}
		section = "none";
		afterBlank = false;
		if (GOOGLE_SECTION.test(trimmed)) {
			section = "google";
			sectionIndent = indent;
			numbers.add(line.number);
		} else if (NUMPY_SECTION.test(trimmed) && underlineNext) {
			section = "numpy";
			sectionIndent = indent;
			numbers.add(line.number);
			numbers.add(next.number);
			index += 1;
		}
	}
	return numbers;
}

function analyzeGroup(marker: CommentMarker, lines: AddedLine[]): Finding[] {
	const findings: Finding[] = [];
	const sectionLines = pythonSectionLineNumbers(lines);
	let exempt: "none" | "todo" | "doctag" = "none";
	let commentCount = 0;
	let codeCount = 0;
	// Unchanged code counts only when a later new prose line follows it.
	let pendingCode = 0;
	let spanCode = 0;
	let firstProse: AddedLine | undefined;
	let previous: AddedLine | undefined;
	for (const line of lines) {
		const continuation = previous !== undefined && previous.number + 1 === line.number;
		previous = line;
		if (!continuation) exempt = "none";
		if (line.pythonContext === "string") {
			exempt = "none";
			if (line.text.trim() !== "" && !line.unchanged) codeCount += 1;
			else if (line.text.trim() !== "" && firstProse !== undefined) pendingCode += 1;
			continue;
		}
		const body = line.pythonContext === "docstring" ? docstringBody(line.text) : commentBody(line.text, marker);
		if (body === undefined) {
			exempt = "none";
			if (line.text.trim() !== "" && !line.unchanged) codeCount += 1;
			else if (line.text.trim() !== "" && firstProse !== undefined) pendingCode += 1;
			const inline = inlineBody(line.text, marker);
			if (!line.unchanged && inline !== undefined && CHANGE_HISTORY.test(inline)) {
				findings.push({ path: line.path, number: line.number, rule: "change-history", text: inline });
			}
			continue;
		}
		if (body === "") {
			exempt = "none";
			continue;
		}
		if (line.todoExempt) {
			exempt = "none";
			continue;
		}
		if (exempt === "todo") continue;
		if (TODO_LINE.test(body)) {
			exempt = "todo";
			continue;
		}
		if (sectionLines.has(line.number) || exempt === "doctag" || isDocTagBody(body)) {
			exempt = sectionLines.has(line.number) ? "none" : "doctag";
			if (!line.unchanged && CHANGE_HISTORY.test(body)) {
				findings.push({ path: line.path, number: line.number, rule: "change-history", text: body });
			}
			continue;
		}
		if (EXEMPT.test(body) || COMMENTED_CODE.test(body)) continue;
		if (line.unchanged) continue;
		commentCount += 1;
		firstProse ??= line;
		spanCode += pendingCode;
		pendingCode = 0;
		findings.push(...proseFindings(line, body));
	}
	if (firstProse !== undefined && commentCount >= 3 && commentCount > codeCount + spanCode) {
		findings.push({
			path: firstProse.path,
			number: firstProse.number,
			rule: "comment-density",
			text: `${commentCount} comment lines for ${codeCount + spanCode} code lines in one change`,
		});
	}
	return findings;
}

function commentBody(line: string, marker: CommentMarker): string | undefined {
	const trimmed = line.trim();
	if (marker === "//") {
		if (/^\/\/\/(?:\s|$)/.test(trimmed)) return trimmed.slice(3).trim();
		if (trimmed.startsWith("//")) return trimmed.slice(2).trim();
		if (/^(?:\/\*|\*\/|\*(?=\s|$))/.test(trimmed)) {
			return trimmed.replace(/^(?:\/\*+|\*\/|\*)/, "").replace(/\*\/\s*$/, "").trim();
		}
		return undefined;
	}
	if (marker === "--") {
		if (/^---(?:\s|@|$)/.test(trimmed)) return trimmed.slice(3).trim();
		if (trimmed.startsWith("--")) return trimmed.slice(2).trim();
		return undefined;
	}
	return trimmed.startsWith("#") ? trimmed.slice(1).trim() : undefined;
}

function docstringBody(line: string): string {
	const text = line.trim().replace(/^[rRuU]?(?:"""|''')/, "");
	const closing = text.search(/(?:"""|''')\s*(?:#.*)?$/);
	return (closing < 0 ? text : text.slice(0, closing)).trim();
}

function inlineBody(line: string, marker: CommentMarker): string | undefined {
	const token = ` ${marker}`;
	let quote: string | undefined;
	for (let index = 0; index < line.length; index += 1) {
		const char = line[index];
		if (quote !== undefined) {
			if (char === "\\") index += 1;
			else if (char === quote) quote = undefined;
			continue;
		}
		if (char === '"' || char === "'" || char === "`") {
			quote = char;
			continue;
		}
		if (line.startsWith(token, index)) return line.slice(index + token.length).trim();
	}
	return undefined;
}

function isDocTagBody(body: string): boolean {
	return DOC_TAG.test(body) || SPHINX_TAG.test(body);
}

function unclosedTripleQuote(code: string): string | undefined {
	let quote: string | undefined;
	let index = 0;
	while (index < code.length) {
		const char = code[index];
		if (quote !== undefined) {
			if (char === "\\") {
				index += 2;
			} else {
				if (char === quote) quote = undefined;
				index += 1;
			}
			continue;
		}
		if (char === "#") return undefined;
		const triple = code.slice(index, index + 3);
		if (triple === '"""' || triple === "'''") {
			const close = closingTripleQuote(code.slice(index + 3), triple);
			if (close === undefined) return triple;
			index += 3 + close;
			continue;
		}
		if (char === '"' || char === "'") quote = char;
		index += 1;
	}
	return undefined;
}

function closingTripleQuote(text: string, delimiter: string): number | undefined {
	for (let index = 0; index < text.length; ) {
		if (text[index] === "\\") {
			index += 2;
			continue;
		}
		if (text.startsWith(delimiter, index)) return index + delimiter.length;
		index += 1;
	}
	return undefined;
}

function proseFindings(line: AddedLine, body: string): Finding[] {
	if (CHANGE_HISTORY.test(body)) {
		return [{ path: line.path, number: line.number, rule: "change-history", text: body }];
	}
	if (NARRATION.test(body) && !WHY.test(body)) {
		return [{ path: line.path, number: line.number, rule: "code-narration", text: body }];
	}
	return [];
}

function deduplicate(findings: Finding[]): Finding[] {
	const seen = new Set<string>();
	return findings.filter((finding) => {
		const key = `${finding.path}\0${finding.number}\0${finding.rule}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}
