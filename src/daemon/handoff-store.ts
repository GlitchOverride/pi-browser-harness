import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { errnoCode } from "../util/guards";

export type SavedHandoff =
  "in_flight" | "draining" | "handed_off" | "uncertain";

// The caller supplies a private, durable directory; never silently reset an unreadable marker.
export function createHandoffStore(path: string) {
  const syncDirectory = (): void => {
    const fd = openSync(dirname(path), constants.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  const createMarker = (file: string, state: SavedHandoff): void => {
    const fd = openSync(
      file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      writeFileSync(fd, state + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  return {
    load: (): SavedHandoff | null => {
      try {
        const state = readFileSync(path, "utf8").trim();
        return state === "handed_off" || state === "draining"
          ? state
          : "uncertain";
      } catch (error) {
        if (errnoCode(error) === "ENOENT") return null;
        throw error;
      }
    },
    lock: (state: SavedHandoff): void => {
      createMarker(path, state);
      syncDirectory();
    },
    update: (state: SavedHandoff): void => {
      const next = `${path}.${process.pid}.next`;
      createMarker(next, state);
      renameSync(next, path);
      syncDirectory();
    },
    unlock: (): void => {
      unlinkSync(path);
      syncDirectory();
    },
  };
}
