import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import type { BrowserClient } from "./client";
import { ensureDaemon } from "./daemon/spawn";

// Recovery is an operator decision, not a model-callable browser tool.
export function registerRecoveryCommand(
  pi: ExtensionAPI,
  client: BrowserClient,
  ensure: () => Promise<boolean> = ensureDaemon,
): void {
  pi.registerCommand("browser-recover", {
    description:
      "Recover an uncertain browser handoff after checking prior work has stopped",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("Recovery requires an interactive Pi session.", "error");
        return;
      }
      if (!(await ensure())) {
        ctx.ui.notify("The browser daemon could not be started.", "error");
        return;
      }
      const transport = client.transport();
      if (transport.state() !== "open") {
        const connected = await transport.connect("", { timeoutMs: 10_000 });
        if (!connected.success) {
          ctx.ui.notify(connected.error.message, "error");
          return;
        }
      }
      const status = await transport.request("Daemon.handoffStatus", {});
      if (!status.success) {
        ctx.ui.notify(status.error.message, "error");
        return;
      }
      if (
        typeof status.data !== "object" ||
        status.data === null ||
        !("phase" in status.data) ||
        status.data.phase !== "uncertain"
      ) {
        ctx.ui.notify(
          "The daemon is not in an uncertain state; recovery is unavailable.",
          "warning",
        );
        return;
      }
      const confirmed = await ctx.ui.confirm(
        "Recover browser handoff?",
        "A previous browser operation or unrestricted script may still be running. Verify it has stopped before continuing. Recovery keeps this daemon in handoff; a separate browser_takeover is still required. Other browser connections are not controlled.",
      );
      if (!confirmed) {
        ctx.ui.notify(
          "Recovery cancelled; the daemon remains blocked.",
          "info",
        );
        return;
      }
      const result = await transport.request("Daemon.recover", {});
      if (!result.success) {
        ctx.ui.notify(result.error.message, "error");
        return;
      }
      ctx.ui.notify(
        "Recovered to handoff. Browser mutations remain blocked until browser_takeover.",
        "info",
      );
    },
  });
}
