import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { backfill } from "../server/backfill.mjs";
import { buildReport } from "../server/report.mjs";
import { estimate } from "../server/estimator.mjs";
import { createStore } from "../server/storage.mjs";

const T0 = Date.parse("2026-11-25T10:00:00.000Z");
const NOW = new Date("2026-11-26T12:00:00.000Z");

/** A record shaped exactly like the live collector's for a tool-free OpenCode turn. */
function liveRecord(key, sessionID, recordedAt) {
  const result = estimate({ providerID: "mistral", modelID: "mistral-small-latest", outputTokenCount: 40, latencySeconds: 2 });
  return { version: 1, key, sessionID, harness: "opencode", recordedAt, ...result,
    providerID: "mistral", modelID: "mistral-small-latest", latencySeconds: 2, prompt: "user_message",
    timing: "opencode-rounded-tool-free-step-model-time-proxy", attribution: "opencode-single-visible-step-model" };
}

test("backfilled requests, legacy records, and vibe-free aliases merge cleanly with multi-criteria totals", async () => {
  const store = createStore(join(await mkdtemp(join(tmpdir(), "ecologits-")), "ledger"));
  const db = new DatabaseSync(":memory:");
  db.exec("create table session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text)");
  const insert = db.prepare("insert into session_message values (?, ?, 'assistant', 0, ?, ?, ?)");
  const row = (id, model, output, created) => insert.run(id, "ses_1", created, created,
    JSON.stringify({ model, tokens: { output }, time: { created, completed: created + 3000 } }));
  try {
    // Two old requests, one from a day ago, one from three weeks ago.
    row("m_old", { id: "mistral-small-4-119b", providerID: "alan" }, 100, T0 - 20 * 86_400_000);
    row("m_new", { id: "zai-glm-5-3-flash", providerID: "mistral" }, 100, T0);
    await backfill({ db, store, before: T0 + 60_000 });

    // One live Vibe turn recorded under legacy `zai-glm-5-3-flash-vibe-free` without waterLiters/adpeGramsSb:
    // must merge into `mistral/zai-glm-5-3-flash` and hydrate missing criteria!
    const flashEst = estimate({ providerID: "mistral", modelID: "zai-glm-5-3-flash", outputTokenCount: 80 });
    delete flashEst.waterLiters;
    delete flashEst.adpeGramsSb;
    await store.put("records", "a".repeat(64), {
      ...flashEst,
      key: "a".repeat(64),
      version: 3,
      harness: "vibe",
      providerID: "mistral",
      modelID: "zai-glm-5-3-flash-vibe-free",
      sessionID: "ses_2",
      recordedAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
      timing: "ecologits-token-derived-latency",
      attribution: "acp-prompt-response-usage",
    });

    const report = await buildReport({ store, now: NOW });
    assert.deepEqual(report.units, { co2e: "gCO2e", energy: "kWh", water: "L", adpe: "gSbeq" });
    assert.equal(report.total.month.observedTurns, 3);
    assert.equal(report.total.month.requests, 2);
    assert.equal(report.total.month.estimatedTurns, 3);
    assert.equal(report.total.week.observedTurns, 2);
    assert.equal(report.total.week.requests, 1);
    assert.equal(report.total.day.requests, 0);
    assert.equal(report.total.day.estimatedTurns, 1);
    assert.ok(report.total.day.waterLiters.max > 0);
    assert.ok(report.total.day.adpeGramsSb.max > 0);
    assert.deepEqual(report.byModel.map((m) => `${m.providerID}/${m.modelID}`),
      ["mistral/zai-glm-5-3-flash", "alan/mistral-small-4-119b"]);
    assert.equal(report.byModel[0].month.estimatedTurns, 2);
    assert.equal(report.byModel[1].month.estimatedTurns, 1);
    assert.ok(report.limitations.some((l) => l.includes("requests, not turns")));
  } finally {
    db.close();
    await rm(store.directory, { recursive: true, force: true });
  }
});

/** One backfilled record, produced by the real backfill from a one-row database. */
async function backfilledRecord() {
  const db = new DatabaseSync(":memory:");
  db.exec("create table session_message (id text, session_id text, type text, seq integer, time_created integer, time_updated integer, data text)");
  db.prepare("insert into session_message values ('m', 'ses_1', 'assistant', 0, ?, ?, ?)").run(T0, T0,
    JSON.stringify({ model: { id: "mistral-small-latest", providerID: "mistral" }, tokens: { output: 10 }, time: { created: T0, completed: T0 + 1000 } }));
  const scratch = createStore(join(await mkdtemp(join(tmpdir(), "ecologits-")), "ledger"));
  try {
    await backfill({ db, store: scratch, before: T0 + 60_000 });
    return (await scratch.list("records")).records[0];
  } finally {
    db.close();
    await rm(scratch.directory, { recursive: true, force: true });
  }
}

test("a request-basis record without its labels is not trusted", async () => {
  const store = createStore(join(await mkdtemp(join(tmpdir(), "ecologits-")), "ledger"));
  try {
    const record = await backfilledRecord();
    await store.put("records", "b".repeat(64), { ...record, key: "b".repeat(64), basis: undefined });
    const report = await buildReport({ store, now: NOW });
    assert.equal(report.total.month.observedTurns, 0);
  } finally { await rm(store.directory, { recursive: true, force: true }); }
});

test("v3 counts Vibe token-derived estimates (including DeepSeek) but rejects explicit latency or the wrong catalogue", async () => {
  const store = createStore(join(await mkdtemp(join(tmpdir(), "ecologits-")), "ledger"));
  try {
    const providerID = "mistral", modelID = "deepseek-v4-1-flash-1017";
    const row = {
      ...estimate({ providerID, modelID, outputTokenCount: 100 }),
      version: 3, harness: "vibe", providerID, modelID, sessionID: "ses_3",
      recordedAt: NOW.toISOString(), timing: "ecologits-token-derived-latency",
      attribution: "acp-prompt-response-usage",
    };
    for (const [char, overrides] of [
      ["c", {}],
      ["d", { latencySeconds: 2 }],
      ["e", { assumptions: { ...row.assumptions, catalog: "mistralai/mistral-small-2603" } }],
    ]) {
      const key = char.repeat(64);
      await store.put("records", key, { ...row, key, ...overrides });
    }
    const report = await buildReport({ store, now: NOW });
    assert.equal(report.total.day.observedTurns, 1);
    assert.equal(report.total.day.estimatedTurns, 1);
    assert.equal(report.byModel[0].modelID, "deepseek-v4-1-flash-1017");
  } finally { await rm(store.directory, { recursive: true, force: true }); }
});

test("liveRecord helper produces valid v1 OpenCode record", async () => {
  const store = createStore(join(await mkdtemp(join(tmpdir(), "ecologits-")), "ledger"));
  try {
    await store.put("records", "f".repeat(64), liveRecord("f".repeat(64), "ses_4", NOW.toISOString()));
    const report = await buildReport({ store, now: NOW });
    assert.equal(report.total.day.estimatedTurns, 1);
  } finally { await rm(store.directory, { recursive: true, force: true }); }
});
