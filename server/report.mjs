// SPDX-License-Identifier: Apache-2.0
import { resolveUsageProvider } from "./collector.mjs";
import { loadCustomConfig, normalizeCustomConfig } from "./custom-config.mjs";
import { createStore } from "./storage.mjs";
import { canonicalModelID, estimate, finiteNonnegative, resolveModel, validID } from "./estimator.mjs";

export const limitations = [
  "Estimates, not measurements or billing; bounds describe EcoLogits model uncertainty, not all real-world uncertainty.",
  "Multi-criteria impacts (CO2e, energy, water WCF, abiotic minerals ADPe) use generic EcoLogits hardware, datacenter PUE/WUE, and electricity mix assumptions.",
  "OpenCode generation uses V2 visible output + reasoning once, rounded in Paseo's footer. Hidden or missing usage cannot be recovered.",
  "EcoLogits token/latency inference model does not explicitly account for input context or cache costs; not a full lifecycle footprint.",
  "OpenCode's rounded tool-free step model time is a proxy for request latency and can include local overhead. Turn wall time is never used.",
  "OpenCode's final-step model cannot identify mixed/fallback steps; multi-step turns are unsupported. Even a single visible step cannot attest hidden retries, upstream routing, or the deployment behind an alias.",
  "Paseo-managed child turns with lifecycle hooks are accounted for separately; harness-native subagents and auxiliary calls (e.g. titles/compaction) are not reliably visible or counted.",
  "Offline, unkeyed, or unobserved turns are not counted live. A newer turn can overtake the timeline read; missing exact-match metrics are unsupported. backfill rebuilds past OpenCode sessions from OpenCode's database.",
  "Backfilled records are requests, not turns: one per persisted OpenCode model request of a past session, tool steps included, with exact per-request tokens and times; each window's `requests` counts them and they stop at the backfill cutoff.",
  "ACP harnesses (such as Mistral Vibe and Claude Code) report no API latency; EcoLogits derives generation latency from output tokens, never from turn wall time.",
  "ACP turns use prompt-response totals. Paseo drops thoughtTokens, so thinking may be undercounted.",
];

const metricFields = ["co2eGrams", "energyKWh", "waterLiters", "adpeGramsSb"];
const zeroBounds = () => ({ min: 0, max: 0 });
const empty = () => ({
  estimatedTurns: 0,
  co2eGrams: zeroBounds(),
  energyKWh: zeroBounds(),
  waterLiters: zeroBounds(),
  adpeGramsSb: zeroBounds(),
});
const validBounds = (b) => b && finiteNonnegative(b.min) && finiteNonnegative(b.max) && b.min <= b.max;
const validKey = (r) => typeof r?.key === "string" && /^[a-f0-9]{64}$/.test(r.key) && validID(r.sessionID);
const isRequest = (r) => r.basis === "request";

function validAttribution(r, cfg) {
  if (r.version === 1) {
    return (r.timing === "opencode-db-request-time"
      ? isRequest(r) && r.attribution === "opencode-db-request-model"
      : r.timing === "opencode-rounded-tool-free-step-model-time-proxy") &&
      validID(r.providerID) && validID(r.modelID) &&
      resolveModel(r.providerID, r.modelID, { config: cfg }).status !== "unsupported";
  }
  if (r.version === 3) {
    const expectedProvider = resolveUsageProvider(r.harness, cfg);
    const resolved = resolveModel(r.providerID, r.modelID, { config: cfg });
    return Boolean(expectedProvider) && expectedProvider === r.providerID && !isRequest(r) &&
      r.timing === "ecologits-token-derived-latency" && validID(r.attribution) &&
      Number.isSafeInteger(r.generationTokens) && r.generationTokens > 0 && r.latencySeconds === undefined &&
      resolved.status !== "unsupported" && r.assumptions.catalog === resolved.catalog;
  }
  return false;
}

const validRecord = (r, cfg) => validKey(r) &&
  (r.status === "unsupported" ? r.version === 1 && validID(r.reason) :
    r.status === "estimated" && validBounds(r.co2eGrams) && validBounds(r.energyKWh) &&
    (r.waterLiters === undefined || validBounds(r.waterLiters)) &&
    (r.adpeGramsSb === undefined || validBounds(r.adpeGramsSb)) &&
    typeof r.assumptions?.catalog === "string" && Array.isArray(r.assumptions.notes) && validAttribution(r, cfg));

function hydrateCriteria(r, cfg) {
  if (validBounds(r.waterLiters) && validBounds(r.adpeGramsSb)) return r;
  if (Number.isSafeInteger(r.generationTokens) && r.generationTokens > 0) {
    const derived = estimate({
      providerID: r.providerID,
      modelID: r.modelID,
      outputTokenCount: r.generationTokens,
      ...(r.latencySeconds === undefined ? {} : { latencySeconds: r.latencySeconds }),
      config: cfg,
    });
    if (derived.status === "estimated") {
      return {
        ...r,
        waterLiters: r.waterLiters ?? derived.waterLiters,
        adpeGramsSb: r.adpeGramsSb ?? derived.adpeGramsSb,
      };
    }
  }
  return {
    ...r,
    waterLiters: r.waterLiters ?? zeroBounds(),
    adpeGramsSb: r.adpeGramsSb ?? zeroBounds(),
  };
}

const add = (group, r) => {
  group.estimatedTurns++;
  for (const field of metricFields) {
    for (const bound of ["min", "max"]) group[field][bound] += r[field][bound];
  }
};

const dayMs = 24 * 60 * 60 * 1000;

export async function buildReport({ store = createStore(), now = new Date(), config } = {}) {
  const cfg = config ? (config.models instanceof Map ? config : normalizeCustomConfig(config)) : loadCustomConfig();
  const { records, unreadable } = await store.list("records");
  if (unreadable) throw new Error("Unable to read emissions data.");

  const windows = [
    { id: "day", label: "last 24 hours", cutoff: now.getTime() - dayMs },
    { id: "week", label: "last 7 days", cutoff: now.getTime() - 7 * dayMs },
    { id: "month", label: "last 30 days", cutoff: now.getTime() - 30 * dayMs },
  ];
  const buckets = (make) => Object.fromEntries(windows.map(({ id }) => [id, make()]));
  const total = buckets(() => ({ ...empty(), unsupportedTurns: 0, observedTurns: 0, requests: 0 }));
  const models = new Map();
  let untimeableRecords = 0;
  const seen = new Set();
  for (const r of records) {
    if (!validRecord(r, cfg) || seen.has(r.key)) continue;
    seen.add(r.key);
    const recordedAt = typeof r.recordedAt === "string" ? Date.parse(r.recordedAt) : NaN;
    const time = Number.isFinite(recordedAt) ? recordedAt : r.mtimeMs;
    if (!Number.isFinite(time)) {
      untimeableRecords++;
      continue;
    }

    const hydrated = r.status === "estimated" ? hydrateCriteria(r, cfg) : r;
    let model;
    for (const { id, cutoff } of windows) {
      if (time < cutoff) continue;
      total[id].observedTurns++;
      if (isRequest(r)) total[id].requests++;
      if (r.status === "unsupported") {
        total[id].unsupportedTurns++;
        continue;
      }
      if (!model) {
        const providerID = r.providerID;
        const modelID = canonicalModelID(providerID, r.modelID, { config: cfg });
        const key = JSON.stringify([providerID, modelID]);
        if (!models.has(key)) models.set(key, { providerID, modelID, ...buckets(empty) });
        model = models.get(key);
      }
      add(model[id], hydrated);
      add(total[id], hydrated);
    }
  }

  const byModel = [...models.values()].sort((a, b) =>
    b.month.estimatedTurns - a.month.estimatedTurns ||
    a.providerID.localeCompare(b.providerID) || a.modelID.localeCompare(b.modelID));
  return {
    label: "Estimated LLM footprint (EcoLogits; not measured)",
    units: { co2e: "gCO2e", energy: "kWh", water: "L", adpe: "gSbeq" },
    generatedAt: now.toISOString(),
    windows: windows.map(({ id, label, cutoff }) => ({ id, label, since: new Date(cutoff).toISOString() })),
    byModel,
    total,
    untimeableRecords,
    limitations,
  };
}
