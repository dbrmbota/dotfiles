import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	type AddedLine,
	type Finding,
	analyze,
	buildBaseline,
	extractEditAddedLines,
	extractWriteAddedLines,
	normalizeEditInput,
	parseGitDiff,
	subtractBaseline,
} from "./analyze.ts";

function added(path: string, texts: string[], group = 1): AddedLine[] {
	return texts.map((text, index) => ({ path, number: index + 1, text, group }));
}

function summary(findings: Finding[]): [string, number, string][] {
	return findings.map((finding) => [finding.path, finding.number, finding.rule]);
}

function hasRule(findings: Finding[], rule: string): boolean {
	return findings.some((finding) => finding.rule === rule);
}

describe("analyze", () => {
	const gistCases: [string, string, string[], boolean][] = [
		[
			"long yaml",
			"test.yaml",
			[
				"# The migrate role reports like any other.",
				"# It inherits no envFrom.",
				"# The SDK falls back.",
				"envFrom:",
			],
			true,
		],
		[
			"four-line go",
			"test.go",
			[
				"// The restored base may contain a later row.",
				"// Never overwrite it.",
				"// The conflict handler covers constraints.",
				"// The final comparison is authoritative.",
				"insert()",
			],
			true,
		],
		["narration", "test.go", ["// Loop through all rows.", "for rows.Next() {}"], true],
		[
			"history",
			"test.go",
			["// We removed the fallback because it was unsafe.", "run()"],
			true,
		],
		[
			"why",
			"test.go",
			["// Keep the predecessor until the handoff is durable.", "drop()"],
			false,
		],
		["directive", "test.go", ["//nolint:gosec", "run()"], false],
		["commented config", "test.yaml", ["# timeout: 10s", "enabled: true"], false],
	];

	for (const [name, path, texts, expected] of gistCases) {
		it(`matches the gist self-test case "${name}"`, () => {
			assert.equal(analyze(added(path, texts)).length > 0, expected);
		});
	}

	it("flags change history in an inline comment on a code line", () => {
		const findings = analyze(added("main.go", ["x := load() // we removed the cache because it was stale"]));
		assert.deepEqual(summary(findings), [["main.go", 1, "change-history"]]);
	});

	it("ignores a comment marker inside a string literal", () => {
		const texts = [
			'const findings = analyze(added("main.go", ["x := load() // we removed the cache because it was stale"]));',
		];
		assert.deepEqual(analyze(added("analyze.test.ts", texts)), []);
	});

	it("keeps a real trailing comment after a closed string literal", () => {
		const texts = ['const s = "hello"; // We removed the cache because it was stale.'];
		assert.deepEqual(summary(analyze(added("main.ts", texts))), [["main.ts", 1, "change-history"]]);
	});

	it("ignores a comment marker after an escaped quote inside a string", () => {
		const texts = ['const s = "a \\" // we removed the cache because it was stale"; run();'];
		assert.deepEqual(analyze(added("main.ts", texts)), []);
	});

	it("ignores files whose extension has no comment marker", () => {
		for (const path of ["notes.md", "config.json", "page.tmpl"]) {
			assert.deepEqual(analyze(added(path, ["// We removed the fallback because it was unsafe."])), []);
		}
	});

	it("matches hash markers by basename for Makefile and Dockerfile", () => {
		assert.deepEqual(
			summary(analyze(added("build/Makefile", ["# We removed the old target because it was unsafe."]))),
			[["build/Makefile", 1, "change-history"]],
		);
		assert.deepEqual(
			summary(analyze(added("Dockerfile", ["# We removed the cache layer because it was stale."]))),
			[["Dockerfile", 1, "change-history"]],
		);
	});

	it("uses the hash marker for .pyi stub files", () => {
		assert.deepEqual(
			summary(analyze(added("stubs/api.pyi", ["# We removed the cache because it was stale."]))),
			[["stubs/api.pyi", 1, "change-history"]],
		);
	});

	it("uses -- as the comment marker for SQL and Lua", () => {
		assert.deepEqual(
			summary(analyze(added("schema.sql", ["-- We removed the index because it was unused."]))),
			[["schema.sql", 1, "change-history"]],
		);
		assert.deepEqual(
			summary(analyze(added("rows.lua", ["-- Loop through all rows."]))),
			[["rows.lua", 1, "code-narration"]],
		);
	});

	it("does not treat pointer dereferences as comments", () => {
		const derefs = ["*set(value)", "*ptr = 1", "*fn()", "*get(key)", "*run()"];
		for (const path of ["main.go", "main.c", "main.ts"]) {
			assert.deepEqual(analyze(added(path, derefs)), []);
		}
	});

	it("treats block comment and JSDoc lines as comments", () => {
		assert.deepEqual(
			summary(analyze(added("main.ts", ["/* Loop through all rows. */"]))),
			[["main.ts", 1, "code-narration"]],
		);
		assert.deepEqual(
			summary(analyze(added("main.ts", [" * Loop through all rows."]))),
			[["main.ts", 1, "code-narration"]],
		);
	});

	it("treats /// and --- lines with a doc tag as doc-tag lines", () => {
		const ts = ["/// @param a the first input", "/// @param b the second input", "/// @param c the third input"];
		assert.deepEqual(analyze(added("main.ts", ts)), []);
		const lua = ["---@param a number", "---@param b string", "---@param c boolean"];
		assert.deepEqual(analyze(added("rows.lua", lua)), []);
	});

	it("treats bare /// and --- lines as empty separators", () => {
		const ts = ["/// Renders the widget.", "///", "/// It also logs every call."];
		assert.deepEqual(analyze(added("main.ts", ts)), []);
		const lua = ["--- Renders the widget.", "---", "--- It also logs every call."];
		assert.deepEqual(analyze(added("rows.lua", lua)), []);
	});

	it("flags narration in a /// line", () => {
		assert.deepEqual(
			summary(analyze(added("main.ts", ["/// Loop through all rows."]))),
			[["main.ts", 1, "code-narration"]],
		);
	});

	it("exempts a multi-line TODO block with // markers in a short stub", () => {
		const texts = [
			"// TODO: Port the loop from the gist.",
			"// Loop through all rows and keep the first match.",
			"// Set the result from the previous run.",
			"// Dependencies: node:fs only.",
			'throw new Error("not implemented");',
		];
		assert.deepEqual(analyze(added("stub.ts", texts)), []);
	});

	it("exempts a multi-line FIXME block with /* */ markers in a short stub", () => {
		const texts = [
			"/* FIXME: the stub is not implemented yet.",
			" * Loop through the rows and return the first match.",
			" * Set the result from the previous run.",
			" */",
			'throw new Error("not implemented");',
		];
		assert.deepEqual(analyze(added("stub.ts", texts)), []);
	});

	it("ends the TODO exemption after a blank line", () => {
		const texts = ["// TODO: first", "// Loop through the rows.", "", "// Loop through all rows again."];
		assert.deepEqual(summary(analyze(added("main.go", texts))), [["main.go", 4, "code-narration"]]);
	});

	it("ends the TODO exemption after an empty // line", () => {
		const texts = ["// TODO: first", "//", "// Loop through all rows again."];
		assert.deepEqual(summary(analyze(added("main.go", texts))), [["main.go", 3, "code-narration"]]);
	});

	it("ends the TODO exemption after a code line", () => {
		const texts = ["// TODO: first", "run()", "// Loop through all rows again."];
		assert.deepEqual(summary(analyze(added("main.go", texts))), [["main.go", 3, "code-narration"]]);
	});
});

describe("doc-tag exemption", () => {
	it("passes a JSDoc block with a 2-line summary and @param/@returns tags on a one-line signature", () => {
		const texts = [
			"/**",
			" * Renders the widget.",
			" * It also logs every call.",
			" * @param a the first input",
			" * @param b the second input",
			" * @returns the rendered output",
			" */",
			"export function render(a: string, b: string): string { return a + b; }",
		];
		assert.deepEqual(analyze(added("widget.ts", texts)), []);
	});

	it("passes a Doxygen block with \\param tags", () => {
		const texts = [
			"/**",
			" * Renders the widget.",
			" * \\param a the first input",
			" * \\param b the second input",
			" */",
			"export function render(a: string, b: string): void {}",
		];
		assert.deepEqual(analyze(added("widget.ts", texts)), []);
	});

	it("fails a 3-line prose summary above @param tags", () => {
		const texts = [
			"/**",
			" * Renders the widget.",
			" * It flushes the cache first.",
			" * Readers then see the snapshot.",
			" * @param a the first input",
			" */",
		];
		assert.ok(hasRule(analyze(added("widget.ts", texts)), "comment-density"));
	});

	for (const tag of ["@remarks", "\\brief", "\\details"]) {
		it(`does not exempt the prose-wall tag ${tag}`, () => {
			const texts = [
				"/**",
				` * ${tag} Renders the widget.`,
				" * It flushes the cache first.",
				" * Readers then see the snapshot.",
				" */",
			];
			assert.ok(hasRule(analyze(added("widget.ts", texts)), "comment-density"));
		});
	}

	it("flags change history in a @param continuation line", () => {
		const texts = [
			"/**",
			" * Renders the widget.",
			" * @param a the first input, which",
			" *   we removed the cache for because it was stale.",
			" */",
		];
		assert.deepEqual(summary(analyze(added("widget.ts", texts))), [["widget.ts", 4, "change-history"]]);
	});
});

describe("Python docstrings and sections", () => {
	it("flags a single-line narration docstring", () => {
		const texts = ["def f():", '    """Loop through all rows."""'];
		assert.deepEqual(summary(analyze(added("service.py", texts))), [["service.py", 2, "code-narration"]]);
	});

	it("flags a single-line change-history docstring", () => {
		const texts = ["def f():", '    """We removed the cache because it was stale."""'];
		assert.deepEqual(summary(analyze(added("service.py", texts))), [["service.py", 2, "change-history"]]);
	});

	it("flags a 3-line prose docstring as comment-density", () => {
		const texts = [
			"def f():",
			'    """Renders the widget in the page.',
			"    The cache is flushed first.",
			'    Readers then see a snapshot."""',
		];
		const findings = analyze(added("service.py", texts));
		assert.ok(hasRule(findings, "comment-density"));
	});

	it("does not treat a non-docstring multiline string as a docstring", () => {
		const texts = [
			'SQL = """',
			"SELECT *",
			"# We removed the table because it was unused.",
			'FROM rows"""',
			"def f():",
			'    """We removed the cache because it was stale."""',
		];
		assert.deepEqual(summary(analyze(added("service.py", texts))), [["service.py", 6, "change-history"]]);
	});

	it("does not treat return with a triple-quoted string as a docstring", () => {
		const texts = [
			"def f():",
			'    return """',
			"    We removed the cache because it was stale.",
			'    """',
		];
		assert.deepEqual(analyze(added("service.py", texts)), []);
	});

	it("does not treat list elements ending in a triple quote as docstrings", () => {
		const texts = [
			"ITEMS = [",
			'    """',
			"    Loop through all rows.",
			'    """,',
			"]",
		];
		assert.deepEqual(analyze(added("service.py", texts)), []);
	});

	it("passes a Sphinx docstring with a 2-line summary and :param: entries", () => {
		const texts = [
			"def f(a, b):",
			'    """Renders the widget.',
			"    It also logs every call.",
			"    :param a: the first input",
			"    :param b: the second input",
			"    :returns: the rendered output",
			'    """',
		];
		assert.deepEqual(analyze(added("service.py", texts)), []);
	});

	it("flags change history inside a Sphinx entry", () => {
		const texts = [
			"def f(a):",
			'    """Renders the widget.',
			"    :param a: We removed the cache because it was stale.",
			'    """',
		];
		assert.deepEqual(summary(analyze(added("service.py", texts))), [["service.py", 3, "change-history"]]);
	});

	it("passes a Google docstring with a 2-line summary and an Args section", () => {
		const texts = [
			"def f(a, b):",
			'    """Renders the widget.',
			"    It also logs every call.",
			"",
			"    Args:",
			"        a: the first input",
			"        b: the second input",
			"",
			"    Returns:",
			"        the rendered output",
			'    """',
		];
		assert.deepEqual(analyze(added("service.py", texts)), []);
	});

	it("fails a Google docstring with a 3-line summary", () => {
		const texts = [
			"def f(a):",
			'    """Renders the widget.',
			"    It flushes the cache first.",
			"    Readers then see the snapshot.",
			"",
			"    Args:",
			"        a: the first input",
			'    """',
		];
		assert.ok(hasRule(analyze(added("service.py", texts)), "comment-density"));
	});

	it("checks prose after a Google section at base indent as prose", () => {
		const texts = [
			"def f(a):",
			'    """Renders the widget.',
			"",
			"    Args:",
			"        a: the first input",
			"    It also logs every call here.",
			"    It flushes the cache first.",
			'    Readers then see the snapshot."""',
		];
		assert.ok(hasRule(analyze(added("service.py", texts)), "comment-density"));
	});

	it("passes a NumPy docstring with a 1-line summary and Parameters/Returns sections", () => {
		const texts = [
			"def f(a, b):",
			'    """Renders the widget.',
			"",
			"    Parameters",
			"    ----------",
			"    a : int",
			"        The first input.",
			"    b : str",
			"        The second input.",
			"",
			"    Returns",
			"    -------",
			"    str",
			"        The rendered output.",
			'    """',
		];
		assert.deepEqual(analyze(added("service.py", texts)), []);
	});

	it("flags change history inside a NumPy section entry", () => {
		const texts = [
			"def f(a):",
			'    """Renders the widget.',
			"",
			"    Parameters",
			"    ----------",
			"    a : int",
			"        We removed the cache because it was stale.",
			'    """',
		];
		assert.deepEqual(summary(analyze(added("service.py", texts))), [["service.py", 7, "change-history"]]);
	});

	it("does not exempt a NumPy Notes section", () => {
		const texts = [
			"def f(a):",
			'    """Renders the widget.',
			"",
			"    Notes",
			"    -----",
			"    We removed the cache because it was stale.",
			"    It also logs every call here.",
			'    """',
		];
		const findings = analyze(added("service.py", texts));
		assert.ok(hasRule(findings, "comment-density"));
		assert.ok(hasRule(findings, "change-history"));
	});
});

describe("pre-diff Python classification", () => {
	it("catches a violation when an edit replaces a whole docstring including its quotes", () => {
		const lines = extractEditAddedLines("service.py", [
			{
				oldText: '    """Renders the widget.\n    Old line.\n    """',
				newText:
					'    """Renders the widget.\n    It also logs every call here.\n    It flushes the cache first.\n    Readers then see a consistent snapshot.\n    """',
			},
		]);
		assert.ok(hasRule(analyze(lines), "comment-density"));
	});

	it("does not flag comment-like lines when an edit replaces a multiline data string", () => {
		const lines = extractEditAddedLines("query.py", [
			{
				oldText: 'SQL = """\nSELECT *\n"""',
				newText: 'SQL = """\nSELECT *\n# We removed the table because it was unused.\n"""',
			},
		]);
		assert.deepEqual(analyze(lines), []);
	});

	it("catches a violation when a write replaces a docstring", () => {
		const lines = extractWriteAddedLines(
			"service.py",
			'def f():\n    """Renders the widget.\n    It also logs every call here.\n    It flushes the cache first.\n    Readers then see a consistent snapshot.\n    """\n',
			'def f():\n    """Renders.\n    """\n',
		);
		assert.ok(hasRule(analyze(lines), "comment-density"));
	});

	it("does not flag comment-like lines when a write replaces a multiline data string", () => {
		const lines = extractWriteAddedLines(
			"query.py",
			'SQL = """\nSELECT *\n# We removed the table because it was unused.\n"""\n',
			'SQL = """\nSELECT *\n"""\n',
		);
		assert.deepEqual(analyze(lines), []);
	});
});

describe("normalizeEditInput", () => {
	it("accepts the array edits form", () => {
		const input = {
			path: "main.go",
			edits: [
				{ oldText: "a", newText: "b" },
				{ oldText: "c", newText: "d" },
			],
		};
		assert.deepEqual(normalizeEditInput(input), {
			path: "main.go",
			edits: [
				{ oldText: "a", newText: "b" },
				{ oldText: "c", newText: "d" },
			],
		});
	});

	it("accepts a single-object edits value", () => {
		const input = { path: "main.go", edits: { oldText: "a", newText: "b" } };
		assert.deepEqual(normalizeEditInput(input), {
			path: "main.go",
			edits: [{ oldText: "a", newText: "b" }],
		});
	});

	it("accepts JSON-stringified edits", () => {
		const input = {
			path: "main.go",
			edits: JSON.stringify([{ oldText: "a", newText: "b" }]),
		};
		assert.deepEqual(normalizeEditInput(input), {
			path: "main.go",
			edits: [{ oldText: "a", newText: "b" }],
		});
	});

	it("accepts the legacy oldText and newText fields", () => {
		const input = { path: "main.go", oldText: "a", newText: "b" };
		assert.deepEqual(normalizeEditInput(input), {
			path: "main.go",
			edits: [{ oldText: "a", newText: "b" }],
		});
	});
});

describe("extractEditAddedLines", () => {
	it("isolates disjoint edits so two 2-line comments do not merge", () => {
		const lines = extractEditAddedLines("main.go", [
			{ oldText: "run()", newText: "// Keep the cache warm.\n// Because the query is slow.\nrun()" },
			{ oldText: "stop()", newText: "// Keep the index warm.\n// Because the scan is slow.\nstop()" },
		]);
		assert.deepEqual(new Set(lines.map((line) => line.group)), new Set([1, 2]));
		assert.deepEqual(analyze(lines), []);
	});
});

describe("pre-diff TODO classification", () => {
	it("exempts a narration continuation inside an existing // TODO block", () => {
		const lines = extractEditAddedLines("stub.ts", [
			{
				oldText: "// TODO: Port the loop from the gist.\nstub();",
				newText:
					"// TODO: Port the loop from the gist.\n// Loop through all rows and keep the first match.\nstub();",
			},
		]);
		assert.deepEqual(analyze(lines), []);
	});

	it("exempts 3+ continuation lines inside an existing // TODO block without comment-density", () => {
		const lines = extractEditAddedLines("stub.ts", [
			{
				oldText: "// TODO: Port the loop from the gist.\nstub();",
				newText: [
					"// TODO: Port the loop from the gist.",
					"// Loop through all rows.",
					"// Set the result from the previous run.",
					"// Keep the first match only.",
					"stub();",
				].join("\n"),
			},
		]);
		assert.deepEqual(analyze(lines), []);
	});

	it("exempts continuation lines inside an existing /* TODO */ or /* FIXME */ block", () => {
		const todo = extractEditAddedLines("stub.ts", [
			{
				oldText: "/* TODO: Port the loop from the gist.\n */\nstub();",
				newText:
					"/* TODO: Port the loop from the gist.\n * Loop through the rows and return the first match.\n * Set the result from the previous run.\n */\nstub();",
			},
		]);
		const fixme = extractEditAddedLines("stub.ts", [
			{
				oldText: "/*\n * FIXME: the stub is not implemented yet.\n */\nstub();",
				newText:
					"/*\n * FIXME: the stub is not implemented yet.\n * Loop through the rows and return the first match.\n */\nstub();",
			},
		]);
		assert.deepEqual(analyze(todo), []);
		assert.deepEqual(analyze(fixme), []);
	});

	it("exempts continuation lines inside a Python # TODO block or TODO docstring", () => {
		const comment = extractEditAddedLines("stub.py", [
			{
				oldText: "# TODO: Port the loop from the gist.\nstub()",
				newText:
					"# TODO: Port the loop from the gist.\n# Loop through all rows and keep the first match.\nstub()",
			},
		]);
		const docstring = extractEditAddedLines("stub.py", [
			{
				oldText: 'def run():\n    """TODO: Port the loop from the gist.\n    """\n    raise NotImplementedError()',
				newText:
					'def run():\n    """TODO: Port the loop from the gist.\n    Loop through all rows and keep the first match.\n    """\n    raise NotImplementedError()',
			},
		]);
		assert.deepEqual(analyze(comment), []);
		assert.deepEqual(analyze(docstring), []);
	});

	it("exempts continuation lines added under an unchanged // TODO header in a write", () => {
		const existing = "// TODO: Port the loop from the gist.\nstub();";
		const content = [
			"// TODO: Port the loop from the gist.",
			"// Loop through all rows and keep the first match.",
			"// Set the result from the previous run.",
			"stub();",
		].join("\n");
		assert.deepEqual(analyze(extractWriteAddedLines("stub.ts", content, existing)), []);
	});

	it("still flags narration after an unchanged empty // line or code line", () => {
		const afterEmpty = extractEditAddedLines("stub.ts", [
			{
				oldText: "// TODO: Port the loop from the gist.\n//\nstub();",
				newText:
					"// TODO: Port the loop from the gist.\n// Loop through the rows.\n//\n// Loop through all rows again.\nstub();",
			},
		]);
		const afterCode = extractEditAddedLines("stub.ts", [
			{
				oldText: "// TODO: Port the loop from the gist.\nstub();",
				newText:
					"// TODO: Port the loop from the gist.\n// Loop through the rows.\nstub();\n// Loop through all rows again.",
			},
		]);
		assert.deepEqual(summary(analyze(afterEmpty)), [["stub.ts", 4, "code-narration"]]);
		assert.deepEqual(summary(analyze(afterCode)), [["stub.ts", 4, "code-narration"]]);
	});
});

describe("parseGitDiff with subtractBaseline", () => {
	it("ignores pre-existing findings and catches a newly added duplicate", () => {
		const baselineDiff = [
			"--- main.go",
			"+++ main.go",
			"@@ -0,0 +1 @@",
			"+// We removed the fallback because it was unsafe.",
			"",
		].join("\n");
		const baseline = buildBaseline(analyze(parseGitDiff(baselineDiff)));
		assert.deepEqual(subtractBaseline(analyze(parseGitDiff(baselineDiff)), baseline), []);

		const currentDiff = [
			"--- main.go",
			"+++ main.go",
			"@@ -0,0 +1,2 @@",
			"+// We removed the fallback because it was unsafe.",
			"+// We removed the fallback because it was unsafe.",
			"",
		].join("\n");
		const remaining = subtractBaseline(analyze(parseGitDiff(currentDiff)), baseline);
		assert.deepEqual(summary(remaining), [["main.go", 2, "change-history"]]);
	});
});

describe("density with unchanged lines", () => {
	const oldBroker = [
		"package broker",
		"",
		"// NewBroker creates an empty broker.",
		"func NewBroker() *Broker {",
		"\t// TODO: fan out to subscribers.",
		'\tpanic("not implemented")',
		"}",
		"",
		"// Subscribe registers a channel for events.",
		"func (b *Broker) Subscribe() chan int {",
		"\t// TODO: fan out to subscribers.",
		'\tpanic("not implemented")',
		"}",
		"",
		"// Publish sends an event to every subscriber.",
		"func (b *Broker) Publish(event int) {",
		"\t// TODO: fan out to subscribers.",
		'\tpanic("not implemented")',
		"}",
	].join("\n");
	const rewordedBroker = [
		"package broker",
		"",
		"// NewBroker returns a broker with no subscribers yet.",
		"func NewBroker() *Broker {",
		"\t// TODO: fan out to subscribers.",
		'\tpanic("not implemented")',
		"}",
		"",
		"// Subscribe returns a channel that receives later events only.",
		"func (b *Broker) Subscribe() chan int {",
		"\t// TODO: fan out to subscribers.",
		'\tpanic("not implemented")',
		"}",
		"",
		"// Publish fans one event out to every current subscriber.",
		"func (b *Broker) Publish(event int) {",
		"\t// TODO: fan out to subscribers.",
		'\tpanic("not implemented")',
		"}",
	].join("\n");

	it("keeps rewording of docs over unchanged code quiet on write", () => {
		const lines = extractWriteAddedLines("broker.go", rewordedBroker, oldBroker);
		assert.deepEqual(analyze(lines), []);
	});

	it("keeps rewording of docs over unchanged code quiet on edit", () => {
		const lines = extractEditAddedLines("broker.go", [{ oldText: oldBroker, newText: rewordedBroker }]);
		assert.deepEqual(analyze(lines), []);
	});

	it("flags a new prose block added above unchanged code on edit", () => {
		const lines = extractEditAddedLines("broker.go", [
			{
				oldText: 'func NewBroker() *Broker {\n\t// TODO: fan out to subscribers.\n\tpanic("not implemented")\n}',
				newText: [
					"// Subscribers see only events published after they register.",
					"// Slow subscribers miss events instead of blocking Publish.",
					"// Registration never waits on the channel buffer.",
					'func NewBroker() *Broker {\n\t// TODO: fan out to subscribers.\n\tpanic("not implemented")\n}',
				].join("\n"),
			},
		]);
		assert.deepEqual(summary(analyze(lines)), [["broker.go", 1, "comment-density"]]);
	});

	it("keeps an existing narration comment quiet when a code line is added on write", () => {
		const existing = [
			"package broker",
			"",
			"// Loop through the subscribers and drop closed ones.",
			"func prune() {",
			"\trun()",
			"}",
		].join("\n");
		const content = [
			"package broker",
			"",
			"// Loop through the subscribers and drop closed ones.",
			"func prune() {",
			"\tclosed := 0",
			"\trun()",
			"}",
		].join("\n");
		assert.deepEqual(analyze(extractWriteAddedLines("broker.go", content, existing)), []);
	});
});
