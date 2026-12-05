import { Worker } from "node:worker_threads";

export type DiagramValidationResult =
	| { status: "valid" }
	| { status: "invalid"; message: string }
	| { status: "unavailable"; reason: string };

export interface MermaidValidator {
	validate(diagram: string): Promise<DiagramValidationResult>;
	dispose(): Promise<void>;
}

export interface WorkerValidatorOptions {
	workerUrl?: URL;
	bootTimeoutMs?: number;
	parseTimeoutMs?: number;
}

type WorkerMessage =
	| { type: "ready" }
	| { type: "result"; status: "valid" | "invalid" | "internal_error"; message?: string };

interface PendingParse {
	diagram: string;
	resolve: (result: DiagramValidationResult) => void;
}

const DEFAULT_BOOT_TIMEOUT_MS = 10_000;
const DEFAULT_PARSE_TIMEOUT_MS = 5_000;
const DEFAULT_WORKER_URL = new URL("./worker.mjs", import.meta.url);
const DISPOSED_REASON = "validator disposed";

export function createWorkerValidator(options: WorkerValidatorOptions = {}): MermaidValidator {
	return new WorkerValidator(options);
}

class WorkerValidator implements MermaidValidator {
	private readonly workerUrl: URL;
	private readonly bootTimeoutMs: number;
	private readonly parseTimeoutMs: number;
	private worker: Worker | undefined;
	private workerReady = false;
	private disposed = false;
	private inFlight: PendingParse | undefined;
	private readonly queue: PendingParse[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: WorkerValidatorOptions) {
		this.workerUrl = options.workerUrl ?? DEFAULT_WORKER_URL;
		this.bootTimeoutMs = options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
		this.parseTimeoutMs = options.parseTimeoutMs ?? DEFAULT_PARSE_TIMEOUT_MS;
	}

	validate(diagram: string): Promise<DiagramValidationResult> {
		if (this.disposed) return Promise.resolve({ status: "unavailable", reason: DISPOSED_REASON });
		return new Promise((resolve) => {
			this.queue.push({ diagram, resolve });
			this.pump();
		});
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.clearTimer();
		const pending = [...(this.inFlight ? [this.inFlight] : []), ...this.queue.splice(0)];
		this.inFlight = undefined;
		for (const item of pending) item.resolve({ status: "unavailable", reason: DISPOSED_REASON });
		await this.terminateWorker();
	}

	private pump(): void {
		if (this.inFlight || this.queue.length === 0) return;
		if (!this.worker) {
			this.spawn();
			return;
		}
		if (!this.workerReady) return;
		const next = this.queue.shift();
		if (!next) return;
		this.inFlight = next;
		this.worker.postMessage({ diagram: next.diagram });
		this.armTimer(this.parseTimeoutMs, "parse timed out");
	}

	private spawn(): void {
		let worker: Worker;
		try {
			worker = new Worker(this.workerUrl);
		} catch (error) {
			this.handleFailure(`worker failed to start: ${String(error)}`);
			return;
		}
		this.worker = worker;
		worker.unref();
		worker.on("message", (message: WorkerMessage) => {
			if (this.worker === worker) this.handleMessage(message);
		});
		worker.on("error", (error: Error) => this.failIfCurrent(worker, `worker error: ${error.message}`));
		worker.on("exit", (code: number) => this.failIfCurrent(worker, `worker exited with code ${code}`));
		this.armTimer(this.bootTimeoutMs, "worker boot timed out");
	}

	private handleMessage(message: WorkerMessage): void {
		if (message.type === "ready") {
			this.workerReady = true;
			this.clearTimer();
			this.pump();
			return;
		}
		const current = this.inFlight;
		if (!current) return;
		this.clearTimer();
		this.inFlight = undefined;
		current.resolve(toValidationResult(message));
		this.pump();
	}

	private handleFailure(reason: string): void {
		this.clearTimer();
		const failed = this.inFlight;
		this.inFlight = undefined;
		// A boot failure strands the queue: respawning would wait another boot timeout per item.
		const bootFailed = !this.workerReady;
		const stranded = bootFailed ? this.queue.splice(0) : [];
		void this.terminateWorker();
		failed?.resolve({ status: "unavailable", reason });
		for (const item of stranded) item.resolve({ status: "unavailable", reason });
		if (!bootFailed) this.pump();
	}

	// Listeners of a terminated worker must not fail the current one.
	private failIfCurrent(worker: Worker, reason: string): void {
		if (this.worker === worker) this.handleFailure(reason);
	}

	private armTimer(ms: number, reason: string): void {
		this.clearTimer();
		this.timer = setTimeout(() => this.handleFailure(reason), ms);
	}

	private clearTimer(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	private async terminateWorker(): Promise<void> {
		const worker = this.worker;
		this.worker = undefined;
		this.workerReady = false;
		await worker?.terminate().catch(() => undefined);
	}
}

function toValidationResult(message: Exclude<WorkerMessage, { type: "ready" }>): DiagramValidationResult {
	if (message.status === "valid") return { status: "valid" };
	if (message.status === "invalid") return { status: "invalid", message: message.message ?? "" };
	return { status: "unavailable", reason: message.message ?? "internal worker error" };
}
