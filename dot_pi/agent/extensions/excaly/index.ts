import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExcalyAdapter, redactAuthenticatedUrls } from "./cli.ts";
import { registerReviewDelivery } from "./delivery.ts";
import { registerQueryTools } from "./query-tools.ts";
import { registerRenderTools } from "./render-tools.ts";
import { createSessionCoordinator } from "./session.ts";
import { registerSessionTools } from "./tools.ts";

function warn(message: string): void {
  try {
    console.warn(redactAuthenticatedUrls(message));
  } catch {
    // Logging failures must not affect session cleanup.
  }
}

export default function excalyExtension(pi: ExtensionAPI): void {
  const adapter = createExcalyAdapter();
  const runtime = registerReviewDelivery(pi, { reviewWait: adapter.reviewWait, warn });
  const coordinator = createSessionCoordinator({
    adapter,
    listener: runtime.listener,
    delivery: runtime.delivery,
    fileMutationQueue: withFileMutationQueue,
    warn,
  });

  registerQueryTools(pi, { adapter });
  registerRenderTools(pi, { adapter, fileMutationQueue: withFileMutationQueue });
  registerSessionTools(pi, { coordinator });

  pi.on("session_shutdown", async () => {
    try {
      const report = await coordinator.shutdown("session-shutdown");
      for (const failure of report.failures) {
        warn(`excaly: shutdown could not close ${failure.path}: ${failure.error}`);
      }
    } catch (error) {
      warn(`excaly: shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}
