// Rebuilds estimates for past OpenCode sessions from OpenCode's own database.
// The live ledger only sees turns that complete while the plugin runs. This reads
// what OpenCode already stored, strictly read-only, and publishes one record per
// model request that completed before the live ledger started, so nothing is
// counted twice. Requests are not turns: the records say so (basis, timing).
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalModelID, estimate, validID } from "./estimator.mjs";
import { createStore } from "./storage.mjs";

export const defaultDatabase = (env = process.env) =>
  join(env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share"), "opencode", "opencode.db");

/** Start of the first turn the live ledger saw, if any. */
async function firstLiveTurn(store) {
  const { records } = await store.list("starts");
  const times = records.map((r) => Date.parse(r.recordedAt)).filter(Number.isFinite);
  return times.length ? Math.min(...times) : undefined;
}

const metricFields = ["co2eGrams", "energyKWh", "waterLiters", "adpeGramsSb"];

export async function backfill({ database = defaultDatabase(), db, store = createStore(), before, dryRun = false, reestimate = false } = {}) {
  const cutoff = before === undefined ? await firstLiveTurn(store) ?? Date.now()
    : typeof before === "number" ? before : Date.parse(before);
  if (!Number.isFinite(cutoff)) throw new Error("Invalid cutoff time.");
  const own = !db;
  const sqlite = db ?? new DatabaseSync(database, { readOnly: true });
  const summary = {
    database, cutoff: new Date(cutoff).toISOString(), dryRun,
    scanned: 0, eligible: 0, skipped: 0, existing: 0, written: 0, replaced: 0,
    estimated: 0, unsupported: 0, generationTokens: 0,
    co2eGrams: { min: 0, max: 0 },
    energyKWh: { min: 0, max: 0 },
    waterLiters: { min: 0, max: 0 },
    adpeGramsSb: { min: 0, max: 0 },
    reasons: {},
  };
  try {
    const rows = sqlite.prepare("select id, session_id, data from session_message where type = 'assistant' order by rowid").all();
    for (const row of rows) {
      summary.scanned++;
      let message;
      try { message = JSON.parse(row.data); } catch { summary.skipped++; continue; }
      const completed = message?.time?.completed;
      // Later requests belong to the live ledger: taking them too would count them twice.
      if (!Number.isFinite(completed) || completed >= cutoff || !validID(row.session_id) || !validID(row.id)) {
        summary.skipped++;
        continue;
      }
      const key = createHash("sha256").update(JSON.stringify(["request", row.session_id, row.id])).digest("hex");
      const model = message.model ?? {};
      const providerID = model.providerID;
      const modelID = canonicalModelID(providerID, model.id);
      const tokens = message.tokens ?? {};
      const generationTokens = (tokens.output ?? 0) + (tokens.reasoning ?? 0);
      const latencySeconds = Number.isFinite(message.time.created) ? (completed - message.time.created) / 1000 : null;
      const result = estimate({ providerID, modelID, outputTokenCount: generationTokens, latencySeconds });
      const record = {
        version: 1, key, sessionID: row.session_id, harness: "opencode", basis: "request",
        recordedAt: new Date(completed).toISOString(),
        ...(result.status === "estimated"
          ? { ...result, providerID, modelID, latencySeconds,
              timing: "opencode-db-request-time", attribution: "opencode-db-request-model" }
          : { status: "unsupported", reason: result.reason }),
      };
      // Records are write-once. --reestimate replaces a backfilled record only when the
      // estimator would now say something different (an assumption changed, a model was added).
      const existing = await store.get("records", key);
      const stale = reestimate && existing?.basis === "request" && JSON.stringify(existing) !== JSON.stringify(record);
      if (existing && !stale) { summary.existing++; continue; }
      summary.eligible++;
      if (result.status === "estimated") {
        summary.estimated++;
        summary.generationTokens += generationTokens;
        for (const field of metricFields) {
          for (const bound of ["min", "max"]) summary[field][bound] += result[field][bound];
        }
      } else {
        summary.unsupported++;
        const reason = `${providerID ?? "?"}/${model.id ?? "?"}: ${result.reason}`;
        summary.reasons[reason] = (summary.reasons[reason] ?? 0) + 1;
      }
      if (stale) summary.replaced++;
      if (dryRun) continue;
      if (await store.put("records", key, record, { replace: stale })) summary.written++;
    }
  } finally {
    if (own) sqlite.close();
  }
  return summary;
}

export function formatSummary(s) {
  const g = (v) => v === 0 ? "0" : v.toPrecision(4);
  return [
    `OpenCode database: ${s.database}`,
    `Requests completed before ${s.cutoff}${s.dryRun ? " (dry run, nothing written)" : ""}`,
    `  scanned ${s.scanned}: ${s.eligible} to write (${s.replaced} re-estimated), ${s.existing} already in the ledger, ${s.skipped} skipped (unfinished, later, or unusable)`,
    `  written ${s.written}: ${s.estimated} estimated, ${s.unsupported} unsupported`,
    `  estimated ${s.generationTokens} generated tokens: ${g(s.co2eGrams.min)}–${g(s.co2eGrams.max)} gCO2e, ${g(s.energyKWh.min)}–${g(s.energyKWh.max)} kWh, ${g(s.waterLiters.min * 1000)}–${g(s.waterLiters.max * 1000)} mL water, ${g(s.adpeGramsSb.min * 1e6)}–${g(s.adpeGramsSb.max * 1e6)} ugSbeq`,
    ...Object.entries(s.reasons).sort((a, b) => b[1] - a[1]).map(([reason, n]) => `  unsupported: ${reason} ×${n}`),
  ].join("\n");
}
