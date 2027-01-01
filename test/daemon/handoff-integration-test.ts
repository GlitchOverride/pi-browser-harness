import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { registerRecoveryCommand } from "../../src/recovery";
import { ok } from "../../src/util/result";
import { createFakeClient } from "../domains/fake-client";
import { fakeCtx, fakePi } from "../helpers/fake-pi";
import { createDaemon } from "../../src/daemon/index";
import { createIpcServer } from "../../src/daemon/server";
import { createDaemonTransport } from "../../src/daemon/transport";
import { createHandoffStore } from "../../src/daemon/handoff-store";
import type { CdpBridge } from "../../src/daemon/bridge";

const deferred = () => {
  let finish: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    promise,
    resolve: () => {
      if (!finish) throw new Error("missing resolver");
      finish();
    },
  };
};

const makeBridge = (handleRequest: CdpBridge["handleRequest"]): CdpBridge => ({
  start: () => Promise.resolve(),
  stop: () => Promise.resolve(),
  isAlive: () => true,
  getSessionOwner: () => undefined,
  removeClient: () => undefined,
  onEvent: () => undefined,
  onClose: () => undefined,
  handleRequest,
});

const respond: CdpBridge["handleRequest"] = (req, id, send) => {
  send(id, { type: "response", id: req.id, result: { nodes: [] } });
  return Promise.resolve();
};

async function fixture(
  handle: CdpBridge["handleRequest"] = respond,
  missingStore = false,
) {
  const dir = await mkdtemp(join(tmpdir(), "pi-handoff-"));
  const socketPath = join(dir, "daemon.sock");
  const storePath = join(
    dir,
    ...(missingStore ? ["missing", "handoff.lock"] : ["handoff.lock"]),
  );
  const bridge = makeBridge(handle);
  const create = () =>
    createDaemon({
      ipcServer: createIpcServer({ socketPath }),
      cdpBridge: bridge,
      handoffStore: createHandoffStore(storePath),
      exit: () => undefined,
      log: () => undefined,
    });
  let daemon = create();
  await daemon.start();
  const connect = async (id: string) => {
    const client = createDaemonTransport(id, socketPath);
    assert.equal((await client.connect("")).success, true);
    return client;
  };
  return {
    connect,
    restart: async () => {
      await daemon.stop();
      daemon = create();
      await daemon.start();
    },
    dispose: async () => {
      await daemon.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("two clients drain earlier work, block mutations, read AX and resume", async () => {
  const running = deferred();
  const started = deferred();
  const forwarded: string[] = [];
  const f = await fixture(async (req, id, send) => {
    forwarded.push(req.method);
    if (req.method === "Page.navigate") {
      started.resolve();
      await running.promise;
    }
    await respond(req, id, send);
  });
  const a = await f.connect("a");
  const b = await f.connect("b");
  try {
    const mutation = a.request("Page.navigate", {});
    await started.promise;
    let completed = false;
    const handoff = a.request("Daemon.handoff", {}).then((value) => {
      completed = true;
      return value;
    });
    await delay(20);
    assert.equal(completed, false);
    assert.equal((await b.request("Runtime.evaluate", {})).success, false);
    assert.equal(
      (await b.request("Accessibility.getFullAXTree", {})).success,
      true,
    );
    running.resolve();
    assert.equal((await mutation).success, true);
    assert.equal((await handoff).success, true);
    assert.equal(
      (await b.request("Input.dispatchMouseEvent", {})).success,
      false,
    );
    assert.equal((await a.request("Daemon.takeover", {})).success, true);
    assert.equal(
      (await b.request("Input.dispatchMouseEvent", {})).success,
      true,
    );
    assert.deepEqual(forwarded, [
      "Page.navigate",
      "Accessibility.getFullAXTree",
      "Input.dispatchMouseEvent",
    ]);
  } finally {
    await a.close();
    await b.close();
    await f.dispose();
  }
});

test("acknowledged handoff survives restart until explicit takeover", async () => {
  const f = await fixture();
  let client = await f.connect("a");
  try {
    assert.equal((await client.request("Daemon.handoff", {})).success, true);
    await client.close();
    await f.restart();
    client = await f.connect("a");
    assert.equal((await client.request("Page.navigate", {})).success, false);
    assert.equal(
      (await client.request("Target.attachToTarget", {})).success,
      true,
    );
    assert.equal(
      (await client.request("Accessibility.getFullAXTree", {})).success,
      true,
    );
    assert.equal((await client.request("Daemon.takeover", {})).success, true);
    assert.equal((await client.request("Page.navigate", {})).success, true);
  } finally {
    await client.close();
    await f.dispose();
  }
});

test("unsafe script is denied during handoff and taints subsequent handoff", async () => {
  const f = await fixture();
  const a = await f.connect("a");
  const b = await f.connect("b");
  try {
    assert.equal((await a.request("Daemon.handoff", {})).success, true);
    assert.equal((await b.request("Daemon.unsafeBegin", {})).success, false);
    assert.equal((await a.request("Daemon.takeover", {})).success, true);
    assert.equal((await b.request("Daemon.unsafeBegin", {})).success, true);
    let completed = false;
    const handoff = a.request("Daemon.handoff", {}).then((value) => {
      completed = true;
      return value;
    });
    await delay(20);
    assert.equal(completed, false);
    assert.equal((await b.request("Daemon.unsafeEnd", {})).success, true);
    assert.equal((await handoff).success, false);
    assert.equal((await b.request("Page.navigate", {})).success, false);
  } finally {
    await a.close();
    await b.close();
    await f.dispose();
  }
});

test("failed earlier mutation prevents a false handoff", async () => {
  const f = await fixture((req, id, send) => {
    send(id, {
      type: "response",
      id: req.id,
      error: { code: -1, message: "timeout" },
    });
    return Promise.resolve();
  });
  const client = await f.connect("a");
  try {
    assert.equal((await client.request("Runtime.evaluate", {})).success, false);
    assert.equal((await client.request("Daemon.handoff", {})).success, false);
    assert.equal((await client.request("Page.navigate", {})).success, false);
  } finally {
    await client.close();
    await f.dispose();
  }
});

test("restart during drain remains uncertain", async () => {
  const started = deferred();
  const f = await fixture((req) => {
    if (req.method === "Page.navigate") {
      started.resolve();
      return new Promise(() => undefined);
    }
    return Promise.resolve();
  });
  let client = await f.connect("a");
  try {
    const mutation = client.request("Page.navigate", {});
    await started.promise;
    const handoff = client.request("Daemon.handoff", {});
    await delay(20);
    await client.close();
    await Promise.all([mutation, handoff]);
    await f.restart();
    client = await f.connect("a");
    assert.equal((await client.request("Daemon.takeover", {})).success, false);
    assert.equal((await client.request("Runtime.evaluate", {})).success, false);
  } finally {
    await client.close();
    await f.dispose();
  }
});

test("a crash during a mutation before handoff persists uncertainty", async () => {
  const started = deferred();
  const f = await fixture(() => {
    started.resolve();
    return new Promise(() => undefined);
  });
  let client = await f.connect("a");
  try {
    const mutation = client.request("Runtime.evaluate", {});
    await started.promise;
    await client.close();
    await mutation;
    await f.restart();
    client = await f.connect("a");
    const status = await client.request("Daemon.handoffStatus", {});
    assert.equal(status.success, true);
    assert.deepEqual(status.data, { phase: "uncertain" });
    assert.equal((await client.request("Daemon.handoff", {})).success, false);
    assert.equal((await client.request("Runtime.evaluate", {})).success, false);
  } finally {
    await client.close();
    await f.dispose();
  }
});

test("unwritable marker refuses unsafe commands before forwarding", async () => {
  const forwarded: string[] = [];
  const f = await fixture((req, id, send) => {
    forwarded.push(req.method);
    return respond(req, id, send);
  }, true);
  const client = await f.connect("a");
  try {
    assert.equal((await client.request("Runtime.evaluate", {})).success, false);
    assert.equal((await client.request("Daemon.handoff", {})).success, false);
    assert.equal(
      (await client.request("Accessibility.getFullAXTree", {})).success,
      true,
    );
    assert.deepEqual(forwarded, ["Accessibility.getFullAXTree"]);
  } finally {
    await client.close();
    await f.dispose();
  }
});

test("operator recovery keeps mutations blocked until separate takeover", async () => {
  const f = await fixture((req, id, send) => {
    if (req.method === "Runtime.evaluate") {
      send(id, {
        type: "response",
        id: req.id,
        error: { code: -1, message: "uncertain" },
      });
      return Promise.resolve();
    }
    return respond(req, id, send);
  });
  const client = await f.connect("a");
  try {
    assert.equal((await client.request("Runtime.evaluate", {})).success, false);
    assert.equal((await client.request("Page.navigate", {})).success, false);
    assert.equal((await client.request("Daemon.recover", {})).success, true);
    assert.equal((await client.request("Page.navigate", {})).success, false);
    assert.equal(
      (await client.request("Accessibility.getFullAXTree", {})).success,
      true,
    );
    assert.equal((await client.request("Daemon.takeover", {})).success, true);
    assert.equal((await client.request("Page.navigate", {})).success, true);
    assert.equal((await client.request("Daemon.recover", {})).success, false);
  } finally {
    await client.close();
    await f.dispose();
  }
});

test("recovery is refused while an already-admitted request is in flight", async () => {
  const running = deferred();
  const started = deferred();
  const f = await fixture(async (req, id, send) => {
    if (req.method === "Page.navigate") {
      started.resolve();
      await running.promise;
    }
    if (req.method === "Runtime.evaluate") {
      send(id, {
        type: "response",
        id: req.id,
        error: { code: -1, message: "uncertain" },
      });
      return;
    }
    await respond(req, id, send);
  });
  const a = await f.connect("a");
  const b = await f.connect("b");
  try {
    const mutation = a.request("Page.navigate", {});
    await started.promise;
    assert.equal((await b.request("Runtime.evaluate", {})).success, false);
    assert.equal((await b.request("Daemon.recover", {})).success, false);
    running.resolve();
    await mutation;
    assert.equal((await b.request("Daemon.recover", {})).success, true);
    assert.equal(
      (await b.request("Input.dispatchMouseEvent", {})).success,
      false,
    );
    assert.equal((await b.request("Daemon.takeover", {})).success, true);
  } finally {
    await a.close();
    await b.close();
    await f.dispose();
  }
});

test("recovery command requires interactive confirmation and never takes over", async () => {
  const fake = await createFakeClient();
  const calls: string[] = [];
  const transport = {
    ...fake.client.transport(),
    state: () => "open" as const,
    request: (method: string) => {
      calls.push(method);
      return Promise.resolve(
        ok(
          method === "Daemon.handoffStatus"
            ? { phase: "uncertain" }
            : { phase: "handed_off" },
        ),
      );
    },
  };
  const client = { ...fake.client, transport: () => transport };
  const pi = fakePi();
  registerRecoveryCommand(pi.pi, client, () => Promise.resolve(true));
  const command = pi.command("browser-recover");
  const noUI = fakeCtx({ hasUI: false });
  await command.handler("", noUI.ctx);
  assert.deepEqual(calls, []);
  const rejected = fakeCtx({ confirms: [false] });
  await command.handler("", rejected.ctx);
  assert.deepEqual(calls, ["Daemon.handoffStatus"]);
  assert.match(
    rejected.confirmations[0]?.message ?? "",
    /may still be running/,
  );
  const approved = fakeCtx({ confirms: [true] });
  await command.handler("", approved.ctx);
  assert.deepEqual(calls, [
    "Daemon.handoffStatus",
    "Daemon.handoffStatus",
    "Daemon.recover",
  ]);
  assert.match(approved.notices[0]?.message ?? "", /until browser_takeover/);
});
