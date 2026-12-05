import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { backfill } from "../server/backfill.mjs";
import { createStore } from "../server/storage.mjs";

const T0 = Date.parse("2026-11-25T10:00:00.000Z");
const CUTOFF = Date.parse("2026-11-26T00:00:00.000Z");

/** One OpenCode 2.3 `session_message` row per model request. */
const request = (id, model, output, created, completed = created + 4000) => ({
  id, model, created,
  tokens: { input: 1200, output, reasoning: 0 },
  time: { created, firstToken: created + 900, streamed: completed - 300, completed },
});
const mistralModel = { id: "mistral-small-latest", providerID: "mistral", variant: "default" };
const alanModel = { id: "gpt-oss-120b", providerID: "alan" };

function openCode(messages) {
  const db = new DatabaseSync(":memory:");
  db.exec("create table session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text)");
  const insert = db.prepare("insert into session_message values (?, ?, 'assistant', ?, ?, ?, ?)");
  messages.forEach((m, seq) => insert.run(m.id, m.session ?? "ses_1", seq, m.created, m.created,
    JSON.stringify({ model: m.model, tokens: m.tokens, time: m.time, agent: "build" })));
  return db;
}

const messages = [
  request("msg_a", mistralModel, 20, T0),
  request("msg_b", alanModel, 100, T0 + 60_000),
  request("msg_c", mistralModel, 0, T0 + 120_000), // nothing generated
  request("msg_d", mistralModel, 50, T0 + 180_000, CUTOFF + 5000), // finished after the cutoff
  { ...request("msg_e", mistralModel, 50, T0 + 240_000), time: { created: T0 + 240_000 } }, // never finished
  request("msg_f", { id: "mystery-99b", providerID: "alan" }, 30, T0 + 300_000), // unknown model
];

async function setup() {
  const store = createStore(join(await mkdtemp(join(tmpdir(), "ecologits-")), "ledger"));
  const db = openCode(messages);
  return { db, store, cleanup: async () => { db.close(); await rm(store.directory, { recursive: true, force: true }); } };
}

test("past requests become request-basis records; unfinished or later ones are left to the live ledger", async () => {
  const { db, store, cleanup } = await setup();
  try {
    const summary = await backfill({ db, store, before: CUTOFF });
    assert.equal(summary.scanned, 6);
    assert.equal(summary.eligible, 4);
    assert.equal(summary.skipped, 2);
    assert.equal(summary.written, 4);
    assert.equal(summary.estimated, 2);
    assert.equal(summary.unsupported, 2);
    assert.equal(summary.generationTokens, 120);
    assert.ok(summary.co2eGrams.min > 0);

    const { records } = await store.list("records");
    assert.equal(records.length, 4);
    const byModel = new Map(records.map((r) => [r.modelID, r]));
    const a = byModel.get("mistral-small-latest");
    assert.match(a.key, /^[a-f0-9]{64}$/);
    assert.equal(a.sessionID, "ses_1");
    assert.equal(a.recordedAt, new Date(T0 + 4000).toISOString());
    assert.equal(a.basis, "request");
    assert.equal(a.timing, "opencode-db-request-time");
    assert.equal(a.attribution, "opencode-db-request-model");
    assert.equal(a.providerID, "mistral");
    assert.equal(a.generationTokens, 20);
    assert.equal(a.latencySeconds, 4);
    const b = byModel.get("gpt-oss-120b");
    assert.equal(b.status, "estimated");
    assert.equal(a.status, "estimated");
    const unsupported = records.filter((r) => r.status === "unsupported");
    assert.deepEqual(unsupported.map((r) => r.reason).sort(), ["invalid-or-missing-generation-usage", "model-not-in-catalog"]);
    assert.ok(records.every((r) => ["prompt", "content", "text"].every((field) => !(field in r))));
  } finally { await cleanup(); }
});

test("backfill does not estimate requests without a creation timestamp", async () => {
  const db = openCode([{ ...request("msg_g", mistralModel, 50, T0), time: { completed: T0 + 4000 } }]);
  const { store, cleanup } = await setup();
  try {
    await backfill({ db, store, before: CUTOFF });
    const { records } = await store.list("records");
    assert.equal(records.length, 1);
    assert.equal(records[0].reason, "invalid-or-missing-timing");
  } finally { db.close(); await cleanup(); }
});

test("re-running adds nothing, and a dry run writes nothing", async () => {
  const { db, store, cleanup } = await setup();
  try {
    await backfill({ db, store, before: CUTOFF });
    const again = await backfill({ db, store, before: CUTOFF });
    assert.equal(again.existing, 4);
    assert.equal(again.eligible, 0);
    assert.equal(again.written, 0);
    const { records } = await store.list("records");
    assert.equal(records.length, 4);
  } finally { await cleanup(); }
  const dry = await setup();
  try {
    const summary = await backfill({ db: dry.db, store: dry.store, before: CUTOFF, dryRun: true });
    assert.equal(summary.eligible, 4);
    assert.equal(summary.written, 0);
    assert.deepEqual(await dry.store.list("records"), { records: [], unreadable: 0 });
  } finally { await dry.cleanup(); }
});

test("without --before the cutoff is the first turn the live ledger saw", async () => {
  const { db, store, cleanup } = await setup();
  try {
    await store.put("starts", "turn-1", { recordedAt: new Date(T0 + 150_000).toISOString(), key: "x".repeat(64) });
    const summary = await backfill({ db, store });
    assert.equal(summary.cutoff, new Date(T0 + 150_000).toISOString());
    assert.equal(summary.written, 3);
  } finally { await cleanup(); }
  const fresh = await setup();
  try {
    await fresh.store.put("starts", "later", { recordedAt: new Date(T0 + 150_000).toISOString() });
    await fresh.store.put("starts", "earlier", { recordedAt: new Date(T0 + 10_000).toISOString() });
    assert.equal((await backfill({ db: fresh.db, store: fresh.store })).cutoff, new Date(T0 + 10_000).toISOString());
  } finally { await fresh.cleanup(); }
});

test("an invalid cutoff is rejected", async () => {
  const { db, store, cleanup } = await setup();
  try { await assert.rejects(backfill({ db, store, before: "yesterday" }), /Invalid cutoff/); } finally { await cleanup(); }
});

test("--reestimate replaces only records whose estimate changed", async () => {
  const { db, store, cleanup } = await setup();
  try {
    await backfill({ db, store, before: CUTOFF });
    const a = (await store.list("records")).records.find((r) => r.modelID === "gpt-oss-120b");
    const old = { ...a, assumptions: { ...a.assumptions, zone: "WOR" } };
    await store.put("records", a.key, old, { replace: true });
    await assert.rejects(store.put("records", a.key, { ...old, bad: 1n }, { replace: true }), TypeError);
    assert.deepEqual(await store.get("records", a.key), JSON.parse(JSON.stringify(old)));

    const dry = await backfill({ db, store, before: CUTOFF, dryRun: true, reestimate: true });
    assert.equal(dry.replaced, 1);
    assert.equal(dry.written, 0);
    assert.equal((await store.list("records")).records.find((r) => r.key === a.key).assumptions.zone, "WOR");

    assert.equal((await backfill({ db, store, before: CUTOFF })).replaced, 0);
    assert.equal((await store.list("records")).records.find((r) => r.key === a.key).assumptions.zone, "WOR");

    const run = await backfill({ db, store, before: CUTOFF, reestimate: true });
    assert.equal(run.replaced, 1);
    assert.equal(run.written, 1);
    const records = (await store.list("records")).records;
    assert.equal(records.length, 4, "replaced in place, nothing duplicated");
    assert.equal(records.find((r) => r.key === a.key).assumptions.zone, "FRA");
    const again = await backfill({ db, store, before: CUTOFF, reestimate: true });
    assert.equal(again.replaced, 0);
    assert.equal(again.existing, 4);
  } finally { await cleanup(); }
});
