import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contributeServer } from "../server/plugin.mjs";
import { createStore } from "../server/storage.mjs";

// Paseo refuses a contribution that returns nothing ("Plugin contribution must
// return a cleanup function") and registers RPC handlers via server.handle.
test("contributeServer registers turn hooks, serves ecologits.report RPC, and returns cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ecologits-rpc-"));
  const store = createStore(join(dir, "ledger"));
  try {
    const hooks = new Map();
    const rpcs = new Map();
    const fakeContract = { name: "ecologits.report" };
    const cleanup = contributeServer(
      {
        handle: (contract, handler) => rpcs.set(contract.name, handler),
        registerProvider() {},
        registerUsageSource() {},
        registerWorktreeManager() {},
        registerSettings() {},
        addHook: (name, handler) => hooks.set(name, handler),
        on() {},
        before() {},
      },
      { reportRpc: fakeContract, store },
    );
    assert.equal(typeof cleanup, "function");
    assert.deepEqual([...hooks.keys()].sort(), ["agent.turn.after", "agent.turn.before"]);
    for (const handler of hooks.values()) assert.equal(typeof handler, "function");
    assert.equal(typeof rpcs.get("ecologits.report"), "function");

    const report = await rpcs.get("ecologits.report")({});
    assert.deepEqual(report.units, { co2e: "gCO2e", energy: "kWh", water: "L", adpe: "gSbeq" });
    assert.equal(report.total.month.estimatedTurns, 0);
    await cleanup();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
