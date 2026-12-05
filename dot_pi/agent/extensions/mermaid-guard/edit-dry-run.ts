import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import type { createEditToolDefinition, EditOperations, EditToolInput } from "@earendil-works/pi-coding-agent";

export type DryRunEditResult =
	| { status: "ok"; preContent: string; postContent: string }
	| { status: "edit_failed" }
	| { status: "unavailable"; reason: string };

export type DryRunEditFn = (cwd: string, input: unknown) => Promise<DryRunEditResult>;

type EditToolFactory = typeof createEditToolDefinition;
type EditExecuteContext = Parameters<ReturnType<EditToolFactory>["execute"]>[4];

interface EditCapture {
	preContent?: string;
	postContent?: string;
}

const DRY_RUN_TOOL_CALL_ID = "mermaid-guard-dry-run";

let cachedEditTool: Promise<EditToolFactory> | undefined;

export function createDryRunEdit(loadEditTool: () => Promise<EditToolFactory> = loadPiEditTool): DryRunEditFn {
	return async (cwd, input) => {
		let createTool: EditToolFactory;
		try {
			createTool = await loadEditTool();
		} catch (error) {
			return { status: "unavailable", reason: String(error instanceof Error ? error.message : error) };
		}
		const capture: EditCapture = {};
		try {
			const definition = createTool(cwd, { operations: createCapturingOperations(capture) });
			const args: unknown = structuredClone(input);
			const params = definition.prepareArguments ? definition.prepareArguments(args) : (args as EditToolInput);
			// Pi's edit execute reads only ctx.cwd during the dry run.
			await definition.execute(DRY_RUN_TOOL_CALL_ID, params, undefined, undefined, { cwd } as EditExecuteContext);
		} catch {
			return { status: "edit_failed" };
		}
		if (capture.preContent === undefined || capture.postContent === undefined) return { status: "edit_failed" };
		return { status: "ok", preContent: capture.preContent, postContent: capture.postContent };
	};
}

export const dryRunPiEdit: DryRunEditFn = createDryRunEdit();

function loadPiEditTool(): Promise<EditToolFactory> {
	cachedEditTool ??= import("@earendil-works/pi-coding-agent")
		.then((piModule) => piModule.createEditToolDefinition)
		.catch((error: unknown) => {
			cachedEditTool = undefined;
			throw error;
		});
	return cachedEditTool;
}

function createCapturingOperations(capture: EditCapture): EditOperations {
	return {
		access: (absolutePath) => access(absolutePath, constants.R_OK),
		readFile: async (absolutePath) => {
			const buffer = await readFile(absolutePath);
			capture.preContent = buffer.toString("utf8");
			return buffer;
		},
		writeFile: async (_absolutePath, content) => {
			capture.postContent = content;
		},
	};
}
