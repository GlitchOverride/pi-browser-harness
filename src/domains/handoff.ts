import { Type } from "typebox";
import { defineBrowserTool } from "../util/tool";
import { err, ok } from "../util/result";

const controlTool = (
  name: "browser_handoff" | "browser_takeover",
  method: string,
) =>
  defineBrowserTool({
    name,
    label: name,
    description:
      name === "browser_handoff"
        ? "Hand browser control to the user after pending requests finish."
        : "Return browser control to the agent.",
    promptSnippet: name,
    promptGuidelines: [],
    parameters: Type.Object({}),
    concurrency: "parallel",
    ensureAlive: false,
    async handler(_args, { client }) {
      const result = await client
        .transport()
        .request(method, {}, { timeoutMs: 120_000 });
      return result.success
        ? ok({ text: `${name} succeeded` })
        : err({ kind: "internal", message: result.error.message });
    },
  });
export const handoffTool = controlTool("browser_handoff", "Daemon.handoff");
export const takeoverTool = controlTool("browser_takeover", "Daemon.takeover");
