import type { SavedHandoff } from "./handoff-store";

export type HandoffGate = ReturnType<typeof createHandoffGate>;
export const BLOCKED_MESSAGE =
  "Browser handoff active: only accessibility snapshots are allowed";

const READ_ONLY_METHODS = new Set([
  "Accessibility.getFullAXTree",
  "Target.getTargets",
  "Target.setDiscoverTargets",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Browser.getWindowForTarget",
  "Page.enable",
  "DOM.enable",
  "Runtime.enable",
  "Network.enable",
  "Accessibility.enable",
  "Log.enable",
]);

type GateStore = {
  load(): SavedHandoff | null;
  lock(state: SavedHandoff): void;
  update(state: SavedHandoff): void;
  unlock(): void;
};

// All requests that can touch the protected browser must pass through this daemon.
export function createHandoffGate(store: GateStore) {
  const saved = store.load();
  let markerPresent = saved !== null;
  let phase: "open" | "draining" | "handed_off" | "uncertain" =
    saved === "handed_off" ? "handed_off" : saved ? "uncertain" : "open";
  let pending = 0;
  let unsafePending = 0;
  let uncertain = false;
  let drained: (() => void) | undefined;

  const persist = (state: SavedHandoff): void => {
    if (markerPresent) store.update(state);
    else {
      store.lock(state);
      markerPresent = true;
    }
  };
  return {
    status: () => phase,
    admit(method: string): ((failure?: boolean) => void) | undefined {
      const safe = READ_ONLY_METHODS.has(method);
      if (phase !== "open" && !safe) return undefined;
      if (!safe) {
        try {
          if (!markerPresent) persist("in_flight");
        } catch {
          phase = "uncertain";
          return undefined;
        }
        unsafePending++;
      }
      pending++;
      let done = false;
      return (failure = false): void => {
        if (done) return;
        done = true;
        if (!safe) {
          unsafePending--;
          if (failure) {
            uncertain = true;
            if (phase === "open") phase = "uncertain";
          }
          if (unsafePending === 0 && phase === "open" && !uncertain) {
            try {
              store.unlock();
              markerPresent = false;
            } catch {
              uncertain = true;
              phase = "uncertain";
            }
          }
        }
        pending--;
        if (pending === 0 && drained) {
          const resume = drained;
          drained = undefined;
          resume();
        }
      };
    },
    async handoff(): Promise<void> {
      if (phase !== "open")
        throw new Error("handoff already active or pending");
      phase = "draining";
      try {
        persist("draining");
      } catch (error) {
        phase = "uncertain";
        throw error;
      }
      if (pending)
        await new Promise<void>((resolve) => {
          drained = resolve;
        });
      if (uncertain) {
        phase = "uncertain";
        throw new Error("prior request outcome uncertain");
      }
      try {
        store.update("handed_off");
      } catch (error) {
        phase = "uncertain";
        throw error;
      }
      phase = "handed_off";
    },
    recover(): void {
      if (phase !== "uncertain")
        throw new Error("recovery is only available for uncertain state");
      if (pending !== 0) throw new Error("requests are still in flight");
      try {
        persist("handed_off");
      } catch (error) {
        phase = "uncertain";
        throw error;
      }
      uncertain = false;
      phase = "handed_off";
    },
    takeover(): void {
      if (phase !== "handed_off") throw new Error("handoff is not active");
      try {
        store.unlock();
        markerPresent = false;
      } catch (error) {
        phase = "uncertain";
        throw error;
      }
      phase = "open";
    },
  };
}
