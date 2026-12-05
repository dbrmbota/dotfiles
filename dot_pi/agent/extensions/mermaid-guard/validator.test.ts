import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createWorkerValidator, type MermaidValidator, type WorkerValidatorOptions } from "./validator.ts";

const VALID_DIAGRAMS: Record<string, string> = {
	flowchart: "flowchart TD\n  A[Start] --> B{Ok?}\n  B -->|yes| C[Done]",
	sequenceDiagram: "sequenceDiagram\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi",
	classDiagram: "classDiagram\n  class Animal {\n    +int age\n  }\n  Animal <|-- Duck",
	"stateDiagram-v2": "stateDiagram-v2\n  [*] --> Still\n  Still --> [*]",
	erDiagram: "erDiagram\n  CUSTOMER ||--o{ ORDER : places",
	gantt: "gantt\n  title A\n  dateFormat YYYY-MM-DD\n  section S\n  Task1 :a1, 2024-01-01, 3d",
	pie: 'pie title Pets\n  "Dogs" : 386\n  "Cats" : 85',
	gitGraph: "gitGraph\n  commit\n  branch dev\n  commit",
	mindmap: "mindmap\n  root((mindmap))\n    Origins\n      Long history",
	timeline: "timeline\n  title History\n  2002 : LinkedIn",
	journey: "journey\n  title My day\n  section Go\n    Make tea: 5: Me",
	C4Context: 'C4Context\n  Person(user, "User")\n  System(sys, "System")\n  Rel(user, sys, "Uses")',
	quadrantChart: "quadrantChart\n  title Reach\n  x-axis Low --> High\n  y-axis Low --> High\n  Campaign A: [0.3, 0.6]",
	"sankey-beta": "sankey-beta\n\nSource,Target,1",
	"xychart-beta": 'xychart-beta\n  x-axis [a, b]\n  y-axis "v" 0 --> 10\n  bar [1, 5]',
	"block-beta": 'block-beta\n  columns 2\n  a["A"] b["B"]',
	"packet-beta": 'packet-beta\n  0-15: "Source Port"\n  16-31: "Destination Port"',
	kanban: "kanban\n  Todo\n    t1[Task one]",
	"architecture-beta": "architecture-beta\n  service db(database)[Database]",
};

const INVALID_DIAGRAMS: Record<string, string> = {
	flowchart: "flowchart TD\n  A -->",
	sequenceDiagram: "sequenceDiagram\n  Alice->>",
	classDiagram: "classDiagram\n  class Foo {",
	"stateDiagram-v2": "stateDiagram-v2\n  [*] -->",
	erDiagram: "erDiagram\n  CUSTOMER ||--o{ ORDER",
	pie: 'pie\n  title\n  "A" : abc',
	gitGraph: 'gitGraph\n  commit id:"a" bogus',
	unknownType: "notARealDiagram\n  foo",
};

const SYNTHETIC_WORKER = `
import { parentPort } from "node:worker_threads";
parentPort.postMessage({ type: "ready" });
parentPort.on("message", ({ diagram }) => {
	if (diagram === "crash") process.exit(1);
	if (diagram === "hang") return;
	if (diagram === "internal") {
		parentPort.postMessage({ type: "result", status: "internal_error", message: "TypeError: fixture" });
		return;
	}
	parentPort.postMessage({ type: "result", status: "valid" });
});
`;

const NEVER_READY_WORKER = "setInterval(() => {}, 1000);\n";
const MISSING_MODULE_WORKER = 'import "./does-not-exist.mjs";\n';

const fixtureDir = await mkdtemp("/tmp/mermaid-guard-validator-");
const syntheticWorkerUrl = pathToFileURL(join(fixtureDir, "synthetic.mjs"));
const neverReadyWorkerUrl = pathToFileURL(join(fixtureDir, "never-ready.mjs"));
const missingModuleWorkerUrl = pathToFileURL(join(fixtureDir, "missing-module.mjs"));
await writeFile(join(fixtureDir, "synthetic.mjs"), SYNTHETIC_WORKER);
await writeFile(join(fixtureDir, "never-ready.mjs"), NEVER_READY_WORKER);
await writeFile(join(fixtureDir, "missing-module.mjs"), MISSING_MODULE_WORKER);

after(() => rm(fixtureDir, { recursive: true, force: true }));

async function withValidator<T>(
	options: WorkerValidatorOptions,
	run: (validator: MermaidValidator) => Promise<T>,
): Promise<T> {
	const validator = createWorkerValidator(options);
	try {
		return await run(validator);
	} finally {
		await validator.dispose();
	}
}

describe("worker validator with the real mermaid worker", () => {
	const shared: { validator?: MermaidValidator } = {};
	const realValidator = (): MermaidValidator => (shared.validator ??= createWorkerValidator());
	after(() => shared.validator?.dispose());

	for (const [type, diagram] of Object.entries(VALID_DIAGRAMS)) {
		it(`accepts a valid ${type} diagram`, async () => {
			assert.deepEqual(await realValidator().validate(diagram), { status: "valid" });
		});
	}

	for (const [type, diagram] of Object.entries(INVALID_DIAGRAMS)) {
		it(`rejects an invalid ${type} diagram with a message`, async () => {
			const result = await realValidator().validate(diagram);
			assert.equal(result.status, "invalid");
			assert.ok(result.status === "invalid" && result.message.length > 0);
		});
	}

	it("serializes concurrent validations and returns results in call order", async () => {
		const results = await Promise.all([
			realValidator().validate(VALID_DIAGRAMS.flowchart!),
			realValidator().validate(INVALID_DIAGRAMS.pie!),
			realValidator().validate(VALID_DIAGRAMS.pie!),
		]);
		assert.deepEqual(
			results.map((result) => result.status),
			["valid", "invalid", "valid"],
		);
	});
});

describe("worker validator with synthetic workers", () => {
	it("reports unavailable when the worker never becomes ready", async () => {
		await withValidator({ workerUrl: neverReadyWorkerUrl, bootTimeoutMs: 200 }, async (validator) => {
			assert.equal((await validator.validate("pie")).status, "unavailable");
		});
	});

	it("reports unavailable when the worker module fails to load", async () => {
		await withValidator({ workerUrl: missingModuleWorkerUrl }, async (validator) => {
			assert.equal((await validator.validate("pie")).status, "unavailable");
		});
	});

	it("times out a parse, terminates the worker, and recovers on the next call", async () => {
		await withValidator({ workerUrl: syntheticWorkerUrl, parseTimeoutMs: 200 }, async (validator) => {
			assert.equal((await validator.validate("hang")).status, "unavailable");
			assert.deepEqual(await validator.validate("ok"), { status: "valid" });
		});
	});

	it("reports unavailable after a worker crash and recovers on the next call", async () => {
		await withValidator({ workerUrl: syntheticWorkerUrl }, async (validator) => {
			assert.equal((await validator.validate("crash")).status, "unavailable");
			assert.deepEqual(await validator.validate("ok"), { status: "valid" });
		});
	});

	it("maps an internal worker error to unavailable", async () => {
		await withValidator({ workerUrl: syntheticWorkerUrl }, async (validator) => {
			assert.equal((await validator.validate("internal")).status, "unavailable");
		});
	});

	it("lets the process exit cleanly after dispose()", async () => {
		const scriptPath = join(fixtureDir, "dispose-child.mjs");
		const validatorUrl = new URL("./validator.ts", import.meta.url).href;
		await writeFile(
			scriptPath,
			[
				`import { createWorkerValidator } from ${JSON.stringify(validatorUrl)};`,
				"const validator = createWorkerValidator({ workerUrl: new URL(process.argv[2]) });",
				'const result = await validator.validate("ok");',
				"await validator.dispose();",
				"console.log(result.status);",
			].join("\n"),
		);
		const stdout = await new Promise<string>((resolve, reject) => {
			execFile(process.execPath, [scriptPath, syntheticWorkerUrl.href], { timeout: 20_000 }, (error, out) => {
				if (error) reject(error);
				else resolve(out);
			});
		});
		assert.equal(stdout.trim(), "valid");
	});
});
