# paseo-ecologits

`paseo-ecologits` is a [Paseo](https://paseo.sh) plugin that estimates the environmental footprint of LLM turns using [EcoLogits](https://ecologits.ai). Everything stays on the Paseo host: there is no external service, account, or telemetry.

## What it estimates

For each supported turn, `@ecologits/ecologits.js` computes lower and upper bounds across four environmental indicators:

- **Climate change (`gCO2e`)**: greenhouse gas emissions from electricity use and hardware manufacturing.
- **Electricity (`kWh`)**: datacenter electricity consumption, including cooling and power overhead.
- **Freshwater (`L`)**: water evaporated for datacenter cooling and electricity generation.
- **Minerals and metals (`gSbeq`)**: abiotic resource depletion in grams of antimony equivalent, mainly from server and GPU manufacturing.

Estimates are grouped by model across the last 24 hours, 7 days, and 30 days.

### Supported providers and harnesses

- **OpenCode (`opencode`)**: automatically recognizes every bundled EcoLogits provider (`openai`, `anthropic`, `google`, `mistral`, `cohere`, `huggingface`), plus built-in mappings for `alan` and Mistral-hosted GLM and DeepSeek checkpoints.
- **ACP harnesses (`vibe`, `claude`, or custom)**: estimates turns from Paseo's prompt-response output token totals (`vibe` → `mistral`, `claude` → `anthropic`, plus any harness mapped in `models.json`).

## Install

Make sure plugins are enabled in `~/.paseo/config.json` (`"pluginsEnabled": true`) and a Paseo daemon (`0.17.4` or newer) is running, then install directly from GitHub:

```sh
paseo plugin install https://github.com/vadmbertr/paseo-ecologits
```

Or install from a local checkout:

```sh
npm ci --omit=dev --ignore-scripts
paseo plugin install /absolute/path/to/paseo-ecologits
```

Check that the plugin is active with `paseo plugin ls`.

## View the report

- **In `paseo-tui`**: Run `/emissions`. The TUI queries the `ecologits.report` plugin RPC over its existing Paseo connection, so it works the same way against local and remote daemons.
- **From the command line**: Run `paseo-ecologits-report` (or `node ./bin/report.mjs`) on the Paseo host to print the JSON report.

Records are saved locally under `~/.local/share/paseo-ecologits/emissions` (override with `PASEO_ECOLOGITS_DIR`).

## Custom models and providers (`models.json`)

To register newer models, merge quota-tier aliases, or add custom providers without editing the plugin, create `~/.config/paseo-ecologits/models.json` (or `model.json`, or set `PASEO_ECOLOGITS_MODELS` to another file path). Changes are picked up automatically without restarting Paseo:

```json
{
  "providers": {
    "local-vllm": { "zone": "FRA", "pue": 1.2, "wue": 0.569 }
  },
  "harnesses": {
    "my-acp": "openai"
  },
  "aliases": {
    "mistral": { "some-model-free": "some-model" }
  },
  "models": {
    "openai/gpt-custom": [400, 80],
    "alan/custom-dense-32b": [32],
    "local-vllm/mistral-small": "mistralai/mistral-small-2603"
  }
}
```

Model entries accept `[totalBillions, activeBillions]` for Mixture-of-Experts checkpoints, `[totalBillions]` for dense checkpoints, `{ "total": ..., "active": ... }`, or `"<catalogProvider>/<catalogModel>"` pointing to an existing EcoLogits registry entry.

## Backfill past OpenCode sessions

The plugin records turns that finish while it is running. If you already have past OpenCode sessions on the same machine, you can import their persisted requests once from `~/.local/share/opencode/opencode.db` (read-only) without double-counting live turns:

```sh
node --disable-warning=ExperimentalWarning ./bin/backfill.mjs --dry-run
node --disable-warning=ExperimentalWarning ./bin/backfill.mjs
```

Use `--db <path>` to read another database file, `--before <ISO time>` to set an explicit cutoff timestamp, and `--reestimate` to refresh previously backfilled records if model or grid assumptions change.

## Test

```sh
npm ci --omit=dev --ignore-scripts
npm test
```

## License

Licensed under [Apache-2.0](LICENSE).
