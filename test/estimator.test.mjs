import assert from "node:assert/strict";
import { test } from "node:test";
import { computeLlmImpacts, electricityMixes, lowerBound, upperBound } from "@ecologits/ecologits.js";
import { canonicalModelID, estimate, resolveModel } from "../server/estimator.mjs";

const run = (providerID, modelID) =>
  estimate({ providerID, modelID, outputTokenCount: 1000, latencySeconds: 5 });
const size = (result) => result.assumptions.parametersBillions;

test("Mistral models, GLM checkpoints (including vibe-free), and DeepSeek estimate multi-criteria impacts", () => {
  const small = run("mistral", "mistral-small-latest");
  assert.equal(small.status, "estimated");
  assert.ok(small.waterLiters.min > 0 && small.waterLiters.max >= small.waterLiters.min);
  assert.ok(small.adpeGramsSb.min > 0 && small.adpeGramsSb.max >= small.adpeGramsSb.min);

  const large4 = run("mistral", "mistral-large-4-0");
  assert.equal(large4.status, "estimated");
  assert.equal(large4.assumptions.catalog, "upstream EcoLogits registry entry mistralai/mistral-large-4-0, not in the bundled 3.0.0");
  assert.deepEqual({ total: size(large4).total, active: size(large4).active }, { total: 1050, active: 52 });

  const flagship = run("mistral", "zai-glm-5-3");
  assert.equal(flagship.status, "estimated");
  assert.equal(flagship.assumptions.catalog, "mistralai/zai-glm-5-3");
  assert.equal(flagship.assumptions.zone, small.assumptions.zone);

  const flash = run("mistral", "zai-glm-5-3-flash");
  assert.equal(flash.status, "estimated");
  assert.deepEqual({ total: size(flash).total, active: size(flash).active }, { total: 320, active: 18 });
  assert.ok(flash.energyKWh.min < flagship.energyKWh.min);

  const flashFree = run("mistral", "zai-glm-5-3-flash-vibe-free");
  assert.equal(canonicalModelID("mistral", "zai-glm-5-3-flash-vibe-free"), "zai-glm-5-3-flash");
  assert.deepEqual(flashFree, flash);

  const deepseek = run("mistral", "deepseek-v4-1-flash-1017");
  assert.equal(deepseek.status, "estimated");
  assert.deepEqual({ total: size(deepseek).total, active: size(deepseek).active }, { total: 763, active: 16 });
});

test("unknown models and unsupported providers stay unsupported", () => {
  assert.deepEqual(run("mistral", "zai-glm-9"), { status: "unsupported", reason: "model-not-in-catalog" });
  assert.deepEqual(run("other-provider", "mistral-small-latest"), { status: "unsupported", reason: "provider-not-supported" });
});

test("omitting latency matches EcoLogits' default across all four criteria; invalid explicit latency is rejected", () => {
  const input = { providerID: "mistral", modelID: "mistral-large-4-0", outputTokenCount: 1000 };
  const { parameters, hosting } = resolveModel(input.providerID, input.modelID);
  const mix = electricityMixes.findElectricityMix(hosting.zone);
  const impacts = computeLlmImpacts({
    modelActiveParameterCount: parameters.active, modelTotalParameterCount: parameters.total,
    outputTokenCount: input.outputTokenCount,
    ifElectricityMixGwp: mix.gwp, ifElectricityMixAdpe: mix.adpe,
    ifElectricityMixPe: mix.pe, ifElectricityMixWue: mix.wue,
    datacenterPue: hosting.pue, datacenterWue: hosting.wue,
  });
  const result = estimate(input);
  assert.equal(result.status, "estimated");
  assert.deepEqual(result.co2eGrams, { min: lowerBound(impacts.gwp.value) * 1000, max: upperBound(impacts.gwp.value) * 1000 });
  assert.deepEqual(result.energyKWh, { min: lowerBound(impacts.energy.value), max: upperBound(impacts.energy.value) });
  assert.deepEqual(result.waterLiters, { min: lowerBound(impacts.wcf.value), max: upperBound(impacts.wcf.value) });
  assert.deepEqual(result.adpeGramsSb, { min: lowerBound(impacts.adpe.value) * 1000, max: upperBound(impacts.adpe.value) * 1000 });
  for (const latencySeconds of [0, -1, null, NaN, Infinity])
    assert.equal(estimate({ ...input, latencySeconds }).reason, "invalid-or-missing-timing");
});

test("Alan models resolve dynamically across ARES/ILAAS/bare prefixes and the EcoLogits catalogue", () => {
  const cases = [
    ["gpt-oss-120b", "huggingface_hub/openai/gpt-oss-120b", 117, 5.1],
    ["ARES/gpt-oss-120b", "huggingface_hub/openai/gpt-oss-120b", 117, 5.1],
    ["ILAAS/.gpt-oss-120b", "huggingface_hub/openai/gpt-oss-120b", 117, 5.1],
    ["gemma-4-31b", "google_genai/gemma-4-31b-it", 31, 31],
    ["ILAAS/.gemma-4-31b", "google_genai/gemma-4-31b-it", 31, 31],
    ["ILAAS/.llama-3.1-8b", "huggingface_hub/meta-llama/Meta-Llama-3.1-8B-Instruct", 8.03, 8.03],
    ["ILAAS/.mistral-medium-latest", "mistralai/mistral-medium-2604", 128, 128],
    ["mistral-small-4-119b", "mistralai/mistral-small-2603", 119, 8],
    ["ILAAS/.mistral-small-4-119b", "mistralai/mistral-small-2603", 119, 8],
    ["qwen-3.8-27b", undefined, 27, 27],
    ["ILAAS/.qwen-3.8-27b", undefined, 27, 27],
    ["mimo-v26-flash-mopd", undefined, 309, 15],
    ["ARES/mimo-v26-flash-mopd", undefined, 309, 15],
    ["DeepSeek-V4.1-Flash", undefined, 763, 16],
    ["mellum2-12b-thinking", undefined, 12, 2.5],
    ["mellum2.1-12b-instruct", undefined, 12, 2.5],
    ["ARES/gpt-oss-20b", "huggingface_hub/openai/gpt-oss-20b", 21, 3.6],
    ["ILAAS/.gemma-4-26b-a4b", "google_genai/gemma-4-26b-a4b-it", 26, 4],
    ["llama-3.1-70b", "huggingface_hub/meta-llama/Meta-Llama-3.1-70B-Instruct", 70.55, 70.55],
    ["mistral-large-4", "upstream EcoLogits registry entry mistralai/mistral-large-4, not in the bundled 3.0.0", 1050, 52],
    ["ARES/zai-glm-5.3", "mistralai/zai-glm-5-3", 744, 40],
    ["ARES/qwen-4-80b-a8b-instruct", "explicit MoE size from Alan identifier (80B total / 8B active)", 80, 8],
  ];
  for (const [modelID, catalog, total, active] of cases) {
    const result = run("alan", modelID);
    assert.equal(result.status, "estimated", modelID);
    assert.equal(result.assumptions.zone, "FRA", modelID);
    if (catalog) assert.equal(result.assumptions.catalog, catalog, modelID);
    assert.deepEqual({ total: size(result).total, active: size(result).active }, { total, active }, modelID);
  }
  assert.deepEqual(run("alan", "mystery-99b"), { status: "unsupported", reason: "model-not-in-catalog" });
});
