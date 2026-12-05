import { parseHTML } from "linkedom";
import { parentPort } from "node:worker_threads";

const INTERNAL_ERROR_NAMES = new Set(["TypeError", "ReferenceError", "RangeError"]);

const mermaidReady = loadMermaid();
mermaidReady.then(() => parentPort.postMessage({ type: "ready" }));
parentPort.on("message", (request) => {
	handleRequest(request);
});

async function loadMermaid() {
	// mermaid's DOMPurify reads window/document at import time, so the globals must exist before the dynamic import.
	const { window, document } = parseHTML("<!doctype html><html><body></body></html>");
	globalThis.window = window;
	globalThis.document = document;
	const { default: mermaid } = await import("mermaid");
	return mermaid;
}

async function handleRequest(request) {
	const mermaid = await mermaidReady;
	try {
		await mermaid.parse(request.diagram);
		parentPort.postMessage({ type: "result", status: "valid" });
	} catch (error) {
		parentPort.postMessage(toResult(error));
	}
}

function toResult(error) {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof Error && INTERNAL_ERROR_NAMES.has(error.name)) {
		return { type: "result", status: "internal_error", message };
	}
	return { type: "result", status: "invalid", message };
}
