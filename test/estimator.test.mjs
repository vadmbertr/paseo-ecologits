import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { computeLlmImpacts, electricityMixes, lowerBound, upperBound } from "@ecologits/ecologits.js";
import { loadCustomConfig } from "../server/custom-config.mjs";
import { canonicalModelID, estimate, resolveModel } from "../server/estimator.mjs";

const run = (providerID, modelID, config) =>
  estimate({ providerID, modelID, outputTokenCount: 1000, latencySeconds: 5, config });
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

test("auto-recognizes built-in EcoLogits providers (openai, anthropic, google, cohere, huggingface) and dated snapshots", () => {
  const openai = run("openai", "gpt-5.4");
  assert.equal(openai.status, "estimated");
  assert.equal(openai.assumptions.catalog, "openai/gpt-5.4");
  assert.equal(openai.assumptions.zone, "USA");

  const anthropic = run("anthropic", "claude-sonnet-4-6");
  assert.equal(anthropic.status, "estimated");
  assert.equal(anthropic.assumptions.catalog, "anthropic/claude-sonnet-4-6");
  assert.deepEqual(anthropic.assumptions.pue, { min: 1.09, max: 1.14 });

  // Dated snapshot ID automatically matches base catalogue entry.
  const dated = run("anthropic", "claude-sonnet-4-6-20260514");
  assert.equal(dated.status, "estimated");
  assert.equal(dated.assumptions.catalog, "anthropic/claude-sonnet-4-6");

  const google = run("google", "gemini-2.5-pro");
  assert.equal(google.status, "estimated");
  assert.equal(google.assumptions.catalog, "google_genai/gemini-2.5-pro");

  const cohere = run("cohere", "command-a-03-2025");
  assert.equal(cohere.status, "estimated");
  assert.equal(cohere.assumptions.catalog, "cohere/command-a-03-2025");

  const hf = run("huggingface", "openai/gpt-oss-120b");
  assert.equal(hf.status, "estimated");
  assert.equal(hf.assumptions.catalog, "huggingface_hub/openai/gpt-oss-120b");
});

test("loads optional models.json / model.json overlays for custom models, aliases, and providers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ecologits-cfg-"));
  try {
    const cfgDir = join(dir, "paseo-ecologits");
    await writeFile(join(dir, "model.json"), JSON.stringify({
      providers: {
        "local-vllm": { zone: "FRA", pue: 1.15, wue: 0.3 },
      },
      aliases: {
        openai: { "gpt-custom-free": "gpt-custom" },
      },
      models: {
        "openai/gpt-custom": [400, 80],
        "alan/custom-dense": [32],
        "local-vllm/my-mistral": "mistralai/mistral-small-2603",
      },
    }));
    const cfg = loadCustomConfig({ env: { PASEO_ECOLOGITS_MODELS: join(dir, "model.json"), XDG_CONFIG_HOME: cfgDir } });

    assert.equal(canonicalModelID("openai", "gpt-custom-free", { config: cfg }), "gpt-custom");
    const customOpenai = run("openai", "gpt-custom-free", cfg);
    assert.equal(customOpenai.status, "estimated");
    assert.deepEqual(size(customOpenai), { total: 400, active: 80 });

    const customAlan = run("alan", "ARES/custom-dense", cfg);
    assert.equal(customAlan.status, "estimated");
    assert.deepEqual(size(customAlan), { total: 32, active: 32 });
    assert.equal(customAlan.assumptions.zone, "FRA");

    const customVllm = run("local-vllm", "my-mistral", cfg);
    assert.equal(customVllm.status, "estimated");
    assert.equal(customVllm.assumptions.catalog, "mistralai/mistral-small-2603");
    assert.equal(customVllm.assumptions.pue, 1.15);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
