import {
  models, electricityMixes, PROVIDER_CONFIG_MAP, computeLlmImpacts,
  isParametersMoE, lowerBound, upperBound,
} from "@ecologits/ecologits.js";

// Normalize Alan routing prefixes (ARES/, ILAAS/., etc.) so catalogue lookups
// stay valid when Alan moves models between backends or drops prefixes.
export function normalizeAlanSlug(modelID) {
  if (typeof modelID !== "string") return "";
  const slash = modelID.lastIndexOf("/");
  return (slash >= 0 ? modelID.slice(slash + 1) : modelID).replace(/^\.+/, "").trim().toLowerCase();
}

// Normalize quota/tier suffixes that point to the exact same physical checkpoint
// (e.g. Mistral Vibe's `zai-glm-5-3-flash-vibe-free` -> `zai-glm-5-3-flash`).
export function canonicalModelID(providerID, modelID) {
  if (typeof modelID !== "string") return modelID;
  if (providerID === "mistral") return modelID.replace(/-vibe-free$/, "");
  return modelID;
}

// Overrides for Alan checkpoints whose alias or architecture is absent from the
// bundled EcoLogits 3.0.0 catalogue (keyed by normalized slug).
export const alanModels = {
  "mistral-medium-latest": ["mistralai", "mistral-medium-2604"],
  "mistral-small-4-119b": ["mistralai", "mistral-small-2603"],
  "qwen-3.6-35b-instruct": [35, 3],
  "qwen-3.8-27b": [27, 27],
  "mimo-v26-flash-mopd": [309, 15],
  // DeepSeek-V4.1-Flash MoE (763B checkpoint / 16B active decode parameters).
  "deepseek-v4.1-flash": [763, 16],
  "deepseek-v4-1-flash": [763, 16],
  "deepseek-v4-1-flash-1017": [763, 16],
  // JetBrains Mellum2-12B-A2.5B MoE (12B total / 2.5B active parameters).
  "mellum2-12b-thinking": [12, 2.5],
  "mellum2.1-12b-instruct": [12, 2.5],
};

// GLM open-weight checkpoints served by Mistral (ids zai-glm-*) and Alan.
// EcoLogits files the open weights under mistralai. A value is a catalogue
// entry, or an explicit [total, active] size in billions for releases the
// bundled catalogue does not carry.
export const glmModels = new Map([
  ["glm-5", ["mistralai", "zai-glm-5"]],
  ["glm-5-1", ["mistralai", "zai-glm-5"]],
  ["glm-5-2", ["mistralai", "zai-glm-5-2"]],
  ["glm-5-3", ["mistralai", "zai-glm-5-3"]],
  ["glm-5-3-flash", [320, 18]],
  ["glm-5-4", [744, Number((40 * ((78 + 28) / 78)).toFixed(1))]],
]);
export const glmModel = (modelID) => glmModels.get(modelID.replace(/^zai-/, "").replace(/\./g, "-"));

// Mistral entries newer than the bundled 3.0.0 catalogue (Mistral Large 4 from
// upstream EcoLogits registry; DeepSeek V4.1 Flash MoE 763B/16B hosted by Mistral).
const mistralLarge4 = {
  parameters: { total: 1050, active: 52 },
  warnings: ["model-arch-multimodal"],
};
const deepseekV41Flash = {
  parameters: { total: 763, active: 16 },
  warnings: [],
};
export const upstreamModels = new Map([
  ["mistralai/mistral-large-4-0", mistralLarge4],
  ["mistralai/mistral-large-4-0-8", mistralLarge4],
  ["mistralai/mistral-large-4", mistralLarge4],
  ["mistralai/deepseek-v4-1-flash-1017", deepseekV41Flash],
  ["mistralai/deepseek-v4-1-flash", deepseekV41Flash],
  ["mistralai/deepseek-v4.1-flash", deepseekV41Flash],
]);

export const finiteNonnegative = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;
export const validID = (s) => typeof s === "string" && /^[a-zA-Z0-9_.:/-]{1,256}$/.test(s);
const unsupported = (reason) => ({ status: "unsupported", reason });

const alanCatalogIndex = (() => {
  const index = new Map();
  const variantPenalty = /-(?:gguf|4bit|awq|int8|fp8|pytorch|keras|flax|original|hf)$/i;
  const rank = (entry, exactLeaf) => {
    const directProvider = entry.provider === "huggingface_hub" ? 1 : 0;
    const variant = variantPenalty.test(entry.name) ? 1 : 0;
    const instruct = /-(?:instruct|it)$/i.test(entry.name) ? 0 : 1;
    const community = entry.name.startsWith("mistral-community/") ? 1 : 0;
    return [variant, community, directProvider, exactLeaf ? 0 : 1, instruct, entry.name.length];
  };
  const better = (a, b) => {
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] < b[i];
    }
    return false;
  };
  const register = (key, entry, exactLeaf) => {
    if (!key) return;
    const score = rank(entry, exactLeaf);
    const prev = index.get(key);
    if (!prev || better(score, prev.score)) index.set(key, { entry, score });
  };
  for (const entry of models.byKey.values()) {
    const slash = entry.name.lastIndexOf("/");
    const leaf = (slash >= 0 ? entry.name.slice(slash + 1) : entry.name).toLowerCase();
    register(leaf, entry, true);
    const noMeta = leaf.replace(/^meta-/, "");
    if (noMeta !== leaf) register(noMeta, entry, false);
    const stripped = noMeta.replace(/-(?:instruct|it|chat)$/i, "");
    if (stripped !== noMeta) register(stripped, entry, false);
    const leafStripped = leaf.replace(/-(?:instruct|it|chat)$/i, "");
    if (leafStripped !== leaf) register(leafStripped, entry, false);
  }
  return index;
})();

const alanUpstreamIndex = new Map(
  [...upstreamModels.entries()].map(([catalogID, value]) => [
    catalogID.slice(catalogID.lastIndexOf("/") + 1).toLowerCase(),
    { catalogID, value },
  ]),
);

function parseExplicitMoESlug(slug) {
  const match = /(?:^|[-_.])(\d+(?:\.\d+)?)b[-_.]a(\d+(?:\.\d+)?)b(?:$|[-_.])/i.exec(slug);
  if (!match) return undefined;
  const total = Number(match[1]);
  const active = Number(match[2]);
  if (!Number.isFinite(total) || !Number.isFinite(active) || total <= 0 || active <= 0 || active > total) return undefined;
  return { total, active };
}

function resolveAlanEntry(modelID) {
  const slug = normalizeAlanSlug(modelID);
  if (!slug) return undefined;
  if (Object.hasOwn(alanModels, slug)) {
    const entry = alanModels[slug];
    return typeof entry[0] === "number"
      ? { custom: { total: entry[0], active: entry[1] } }
      : { catalogProvider: entry[0], catalogName: entry[1] };
  }
  const glm = glmModel(slug);
  if (glm) {
    return typeof glm[0] === "number"
      ? { custom: { total: glm[0], active: glm[1] } }
      : { catalogProvider: glm[0], catalogName: glm[1] };
  }
  const bundled = alanCatalogIndex.get(slug);
  if (bundled) {
    return { catalogProvider: bundled.entry.provider, catalogName: bundled.entry.name };
  }
  const upstream = alanUpstreamIndex.get(slug);
  if (upstream) {
    return {
      custom: upstream.value.parameters,
      customCatalog: `upstream EcoLogits registry entry ${upstream.catalogID}, not in the bundled 3.0.0`,
      extraNotes: upstream.value.warnings,
    };
  }
  const moe = parseExplicitMoESlug(slug);
  if (moe) {
    return {
      custom: moe,
      customCatalog: `explicit MoE size from Alan identifier (${moe.total}B total / ${moe.active}B active)`,
      extraNotes: [`Architecture inferred from Alan model identifier (${moe.total}B total / ${moe.active}B active)`],
    };
  }
  return undefined;
}

export function resolveModel(providerID, rawModelID) {
  const modelID = canonicalModelID(providerID, rawModelID);
  if (!validID(providerID) || !validID(modelID))
    return unsupported("invalid-or-missing-model-attribution");
  let catalogProvider;
  let catalogName = modelID;
  let custom;
  let customCatalog;
  let hosting;
  const notes = [];
  if (providerID === "alan") {
    const resolvedAlan = resolveAlanEntry(modelID);
    if (!resolvedAlan) return unsupported("model-not-in-catalog");
    if (resolvedAlan.custom) custom = resolvedAlan.custom;
    if (resolvedAlan.customCatalog) customCatalog = resolvedAlan.customCatalog;
    if (resolvedAlan.catalogProvider) [catalogProvider, catalogName] = [resolvedAlan.catalogProvider, resolvedAlan.catalogName];
    if (resolvedAlan.extraNotes) notes.push(...resolvedAlan.extraNotes);
    hosting = { zone: "FRA", pue: 1.2, wue: 0.569 };
    notes.push("Alan France hosting confirmed; checkpoint identity assumed from configured alias; PUE 1.2 and WUE 0.569 generic assumptions, not measured");
  } else if (providerID === "mistral") {
    catalogProvider = "mistralai";
    const glm = glmModel(modelID);
    if (glm && typeof glm[0] === "number") custom = { total: glm[0], active: glm[1] };
    else if (glm) catalogName = glm[1];
    const defaults = PROVIDER_CONFIG_MAP[catalogProvider];
    hosting = { zone: defaults.datacenterLocation, pue: defaults.datacenterPue, wue: defaults.datacenterWue };
    notes.push("EcoLogits provider hosting defaults assumed, not verified for this request");
  } else return unsupported("provider-not-supported");
  const model = custom ? undefined : models.findModel(catalogProvider, catalogName);
  if (!model && !custom) {
    const catalogID = `${catalogProvider}/${catalogName}`;
    const upstream = upstreamModels.get(catalogID);
    if (upstream) {
      custom = upstream.parameters;
      customCatalog = `upstream EcoLogits registry entry ${catalogID}, not in the bundled 3.0.0`;
      notes.unshift(...upstream.warnings);
    }
  }
  if (!model && !custom) return unsupported("model-not-in-catalog");
  const parameters = custom ?? (isParametersMoE(model.architecture.parameters)
    ? model.architecture.parameters
    : { total: model.architecture.parameters, active: model.architecture.parameters });
  notes.push(...(model?.warnings.map((w) => w.code) ?? []));
  return {
    canonicalModelID: modelID,
    parameters,
    hosting,
    catalog: custom ? customCatalog ?? "explicit architecture size in billions, not a catalogue entry" : `${catalogProvider}/${catalogName}`,
    notes,
  };
}

export function estimate({ providerID, modelID, outputTokenCount, latencySeconds }) {
  // V2 can normalize incomplete usage to zero, which cannot establish a generation footprint.
  if (!Number.isSafeInteger(outputTokenCount) || outputTokenCount <= 0)
    return unsupported("invalid-or-missing-generation-usage");
  if (latencySeconds !== undefined && (!finiteNonnegative(latencySeconds) || latencySeconds === 0))
    return unsupported("invalid-or-missing-timing");
  const resolved = resolveModel(providerID, modelID);
  if (resolved.status === "unsupported") return resolved;
  try {
    const { parameters, hosting } = resolved;
    const mix = electricityMixes.findElectricityMix(hosting.zone);
    const impacts = computeLlmImpacts({
      modelActiveParameterCount: parameters.active,
      modelTotalParameterCount: parameters.total,
      outputTokenCount, ...(latencySeconds === undefined ? {} : { requestLatency: latencySeconds }),
      ifElectricityMixGwp: mix.gwp, ifElectricityMixAdpe: mix.adpe,
      ifElectricityMixPe: mix.pe, ifElectricityMixWue: mix.wue,
      datacenterPue: hosting.pue, datacenterWue: hosting.wue,
    });
    const bound = (value, factor = 1) => ({ min: lowerBound(value) * factor, max: upperBound(value) * factor });
    const co2eGrams = bound(impacts.gwp.value, 1000);
    const energyKWh = bound(impacts.energy.value);
    const waterLiters = bound(impacts.wcf.value);
    const adpeGramsSb = bound(impacts.adpe.value, 1000);
    if (![co2eGrams, energyKWh, waterLiters, adpeGramsSb].every((b) => finiteNonnegative(b.min) && finiteNonnegative(b.max) && b.min <= b.max))
      return unsupported("invalid-estimator-result");
    return {
      status: "estimated",
      co2eGrams,
      energyKWh,
      waterLiters,
      adpeGramsSb,
      generationTokens: outputTokenCount,
      assumptions: { catalog: resolved.catalog, parametersBillions: parameters, ...hosting, notes: resolved.notes },
      estimator: "@ecologits/ecologits.js@3.0.0",
    };
  } catch {
    return unsupported("estimator-failed");
  }
}
