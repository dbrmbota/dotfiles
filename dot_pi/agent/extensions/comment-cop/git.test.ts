import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "./analyze.ts";
import { worktreeFindings } from "./git.ts";

const created: string[] = [];

after(() => {
	for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
	const dir = mkdtempSync("/tmp/comment-cop-git-");
	created.push(dir);
	return dir;
}

function git(cwd: string, ...args: string[]): void {
	execFileSync(
		"git",
		[
			"-c",
			"user.name=comment-cop",
			"-c",
			"user.email=comment-cop@example.invalid",
			"-c",
			"commit.gpgsign=false",
			...args,
		],
		{ cwd, stdio: "ignore" },
	);
}

function makeRepo(): string {
	const dir = makeDir();
	git(dir, "init", "-q");
	return dir;
}

function writeFile(dir: string, relative: string, content: string): void {
	writeFileSync(join(dir, relative), content);
}

function commitFile(dir: string, relative: string, content: string): void {
	writeFile(dir, relative, content);
	git(dir, "add", relative);
	git(dir, "commit", "-qm", "base");
}

function summary(findings: Finding[]): [string, number, string][] {
	return findings.map((finding) => [finding.path, finding.number, finding.rule]);
}

function hasRule(findings: Finding[], rule: string): boolean {
	return findings.some((finding) => finding.rule === rule);
}

describe("worktreeFindings", () => {
	it("returns no findings for a clean repository", () => {
		const dir = makeRepo();
		commitFile(dir, "main.go", "package main\n");
		assert.deepEqual(worktreeFindings(dir), []);
	});

	it("reports violations added to tracked files", () => {
		const dir = makeRepo();
		commitFile(dir, "main.go", "package main\n");
		writeFile(
			dir,
			"main.go",
			"package main\n// We removed the fallback because it was unsafe.\n// Loop through rows.\n",
		);
		assert.deepEqual(summary(worktreeFindings(dir)), [
			["main.go", 2, "change-history"],
			["main.go", 3, "code-narration"],
		]);
	});

	it("reports violations in untracked files", () => {
		const dir = makeRepo();
		commitFile(dir, "README.md", "hello\n");
		writeFile(dir, "util.go", "package util\n// Loop through rows.\n");
		assert.deepEqual(summary(worktreeFindings(dir)), [["util.go", 2, "code-narration"]]);
	});

	it("reads staged files in a repository with no commits", () => {
		const dir = makeRepo();
		writeFile(dir, "main.go", "package main\n// We removed the fallback because it was unsafe.\n");
		git(dir, "add", "main.go");
		assert.deepEqual(summary(worktreeFindings(dir)), [["main.go", 2, "change-history"]]);
	});

	it("skips ignored files", () => {
		const dir = makeRepo();
		commitFile(dir, ".gitignore", "ignored.go\n");
		writeFile(dir, "ignored.go", "package main\n// We removed the fallback because it was unsafe.\n");
		assert.deepEqual(worktreeFindings(dir), []);
	});

	it("returns no findings outside a git repository", () => {
		const dir = makeDir();
		writeFile(dir, "main.go", "package main\n// We removed the fallback because it was unsafe.\n");
		assert.deepEqual(worktreeFindings(dir), []);
	});

	it("classifies a partial edit inside a committed docstring from the working-tree file", () => {
		const dir = makeRepo();
		commitFile(dir, "svc.py", 'def f():\n    """Renders the widget.\n    Readers see the snapshot.\n    """\n');
		writeFile(
			dir,
			"svc.py",
			[
				"def f():",
				'    """Renders the widget.',
				"    Readers see the snapshot.",
				"    It also logs every call here.",
				"    It flushes the cache first.",
				"    Readers then see a consistent state.",
				'    """',
				"",
			].join("\n"),
		);
		assert.ok(hasRule(worktreeFindings(dir), "comment-density"));
	});

	it("does not flag a partial edit inside a committed multiline data string", () => {
		const dir = makeRepo();
		commitFile(dir, "query.py", 'SQL = """\nSELECT *\nFROM rows\n"""\n');
		writeFile(
			dir,
			"query.py",
			'SQL = """\nSELECT *\n# We removed the table because it was unused.\nFROM rows\n"""\n',
		);
		assert.deepEqual(worktreeFindings(dir), []);
	});
});
