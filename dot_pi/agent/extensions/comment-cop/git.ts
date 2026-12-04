/**
 * Synchronous git audit of the worktree for the comment-cop extension. It is
 * Pi-free and uses `spawnSync` with no shell.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	type AddedLine,
	type Finding,
	type PythonLineContext,
	analyze,
	classifyPythonLines,
	isPythonPath,
	markerFor,
	parseGitDiff,
} from "./analyze.ts";

const MAX_FILE_BYTES = 2_000_000;

/** Returns `[]` outside git or when git fails, so the audit never blocks editing. */
export function worktreeFindings(cwd: string): Finding[] {
	const root = runGit(cwd, ["rev-parse", "--show-toplevel"])?.trim();
	if (!root) return [];
	const diff = diffAgainstHead(root) ?? diffUnborn(root);
	const lines = attachPythonContext(root, parseGitDiff(diff));
	const firstFreeGroup = lines.reduce((max, line) => Math.max(max, line.group), 0) + 1;
	return analyze([...lines, ...untrackedLines(root, firstFreeGroup)]);
}

function runGit(cwd: string, args: string[]): string | undefined {
	const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
		cwd,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "ignore"],
	});
	if (result.error || result.status !== 0) return undefined;
	return result.stdout;
}

function diffAgainstHead(root: string): string | undefined {
	if (runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]) === undefined) return undefined;
	return runGit(root, ["diff", "--no-ext-diff", "--unified=0", "--no-color", "--no-prefix", "HEAD", "--"]) ?? "";
}

function diffUnborn(root: string): string {
	const staged =
		runGit(root, ["diff", "--cached", "--no-ext-diff", "--unified=0", "--no-color", "--no-prefix", "--"]) ?? "";
	const unstaged = runGit(root, ["diff", "--no-ext-diff", "--unified=0", "--no-color", "--no-prefix", "--"]) ?? "";
	return [staged, unstaged].join("\n");
}

function attachPythonContext(root: string, lines: AddedLine[]): AddedLine[] {
	const classes = new Map<string, (PythonLineContext | undefined)[]>();
	for (const path of new Set(lines.map((line) => line.path).filter(isPythonPath))) {
		const text = readWorktreeFile(join(root, path));
		if (text !== undefined) classes.set(path, classifyPythonLines(text.split("\n")));
	}
	return lines.map((line) => {
		const pythonContext = classes.get(line.path)?.[line.number - 1];
		return pythonContext === undefined ? line : { ...line, pythonContext };
	});
}

function untrackedLines(root: string, firstGroup: number): AddedLine[] {
	const listing = runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
	if (listing === undefined) return [];
	const lines: AddedLine[] = [];
	let group = firstGroup - 1;
	for (const relative of listing.split("\0")) {
		if (relative === "" || markerFor(relative) === undefined) continue;
		const text = readWorktreeFile(join(root, relative));
		if (text === undefined) continue;
		group += 1;
		text.split("\n").forEach((line, index) => {
			lines.push({ path: relative, number: index + 1, text: line, group });
		});
	}
	return lines;
}

function readWorktreeFile(absolutePath: string): string | undefined {
	try {
		const stat = statSync(absolutePath);
		if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
		return readFileSync(absolutePath, "utf8");
	} catch {
		return undefined;
	}
}
