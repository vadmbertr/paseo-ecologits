// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { loadCustomConfig, normalizeCustomConfig } from "./custom-config.mjs";
import { canonicalModelID, estimate, validID } from "./estimator.mjs";
import { createStore } from "./storage.mjs";

const unsupported = (reason) => ({ status: "unsupported", reason });
const timelineOptions = { direction: "tail", limit: 1, wholeTurns: true };
export const defaultUsageProviders = new Map([
  ["vibe", "mistral"],
  ["claude", "anthropic"],
]);
const refreshAgent = async (agent, context) => (await context.paseo.agents.ref(agent.id).refresh()).agent;
const refetchTurn = (agent, context) => context.paseo.agents.ref(agent.id).timeline.refetch(timelineOptions);

function resolveConfig(config) {
  if (!config) return loadCustomConfig();
  return config.models instanceof Map ? config : normalizeCustomConfig(config);
}

export function resolveUsageProvider(harness, cfg) {
  return cfg.harnesses.get(harness) ?? defaultUsageProviders.get(harness);
}

function durationSeconds(value) {
  if (typeof value !== "string") return undefined;
  const seconds = /^(\d{1,3}\.\d)s$/.exec(value);
  if (seconds) return Number(seconds[1]);
  const minutes = /^(\d{1,6})m ([0-5]?\d)s$/.exec(value);
  return minutes ? 60 * Number(minutes[1]) + Number(minutes[2]) : undefined;
}

function generationTokens(value) {
  if (typeof value !== "string") return undefined;
  const match = /^(?:\d+|\d+\.\d[KM]) ↑ · (\d+|\d+\.\d)([KM])? ↓$/.exec(value);
  if (!match || match[1].includes(".") !== Boolean(match[2])) return undefined;
  return Math.round(Number(match[1]) * (match[2] === "M" ? 1e6 : match[2] === "K" ? 1e3 : 1));
}

const agentMessage = (item) =>
  item.type === "tool_call" && item.name === "agent_message" &&
  typeof item.callId === "string" && item.callId.startsWith("paseo-agent-message:");
const promptId = (item) => agentMessage(item) ? item.callId : item.providerMessageId ?? item.messageId;

function measure(entries, turnId, cfg) {
  const turn = entries.filter((row) => row.turnId === turnId);
  if (!turn.length) return unsupported("missing-correlated-turn");
  const footers = turn.filter((row) => row.turnMetrics?.length);
  if (footers.length !== 1) return unsupported("missing-or-ambiguous-turn-metrics");
  const [footer] = footers;
  const metrics = new Map(footer.turnMetrics.map(({ label, value }) => [label, value]));
  if (metrics.size !== footer.turnMetrics.length) return unsupported("ambiguous-metrics");
  const outputTokenCount = generationTokens(metrics.get("Tokens"));
  if (!Number.isSafeInteger(outputTokenCount) || outputTokenCount <= 0)
    return unsupported("invalid-or-missing-generation-usage");

  if (metrics.has("Steps")) return unsupported("opencode-multistep-models-unverified");
  const prompts = turn.filter(({ item }) => item.type === "user_message" || agentMessage(item));
  const replies = turn.filter(({ item }) => item.type === "assistant_message");
  if (prompts.length !== 1 || !validID(promptId(prompts[0].item)) ||
      replies.length !== 1 || replies[0] !== footer || !validID(footer.item.messageId))
    return unsupported("opencode-unverified-step-boundary");
  if (metrics.has("Tool time") || turn.some(({ item }) => item.type === "tool_call" && !agentMessage(item)))
    return unsupported("opencode-tool-step-timing-unverified");
  const latencySeconds = durationSeconds(metrics.get("Model time"));
  if (!/^~[1-9]\d* tok\/s$/.test(metrics.get("Response")) || !latencySeconds)
    return unsupported("invalid-or-missing-timing");

  const model = /^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.:/-]+)(?: \([a-zA-Z0-9_.:-]+\))?$/.exec(metrics.get("Model"));
  if (!model) return unsupported("invalid-or-missing-model-attribution");
  const [, providerID, rawModelID] = model;
  const modelID = canonicalModelID(providerID, rawModelID, { config: cfg });
  const result = estimate({ providerID, modelID, outputTokenCount, latencySeconds, config: cfg });
  if (result.status !== "estimated") return result;
  return {
    ...result, providerID, modelID, latencySeconds,
    prompt: agentMessage(prompts[0].item) ? "agent_message" : "user_message",
    timing: "opencode-rounded-tool-free-step-model-time-proxy",
    attribution: "opencode-single-visible-step-model",
  };
}

async function measureUsage(event, context, harness, readSnapshot, cfg) {
  const [snapshot, page] = await Promise.all([
    Promise.resolve().then(() => readSnapshot(event.agent, context)).catch(() => undefined),
    Promise.resolve().then(() => refetchTurn(event.agent, context)).catch(() => undefined),
  ]);
  const modelMetrics = (page?.entries ?? []).filter((row) => row.turnId === event.turnId)
    .flatMap((row) => (row.turnMetrics ?? []).filter(({ label }) => label === "Model"));
  if (modelMetrics.length > 1) return unsupported("invalid-or-missing-model-attribution");
  const overtaken = snapshot?.activeTurn?.turnId && snapshot.activeTurn.turnId !== event.turnId;
  const reportedModel = modelMetrics[0]?.value ?? (overtaken ? undefined : snapshot?.model);
  let providerID = resolveUsageProvider(harness, cfg);
  let rawModelID = reportedModel;
  if (!providerID && typeof reportedModel === "string") {
    const slash = reportedModel.indexOf("/");
    if (slash > 0 && slash < reportedModel.length - 1) {
      providerID = reportedModel.slice(0, slash);
      rawModelID = reportedModel.slice(slash + 1);
    }
  }
  const modelID = providerID && rawModelID ? canonicalModelID(providerID, rawModelID, { config: cfg }) : undefined;
  const notes = [
    "No API latency reported; EcoLogits derives generation latency from output tokens, not turn wall time",
    "Uses the ACP prompt-response total exposed as Paseo lastUsage; Paseo may keep old usage if the provider omits it",
    "Paseo's ACP adapter drops thoughtTokens; thinking is undercounted if outputTokens excludes them",
  ];
  const outputTokenCount = overtaken ? undefined : snapshot?.lastUsage?.outputTokens;
  if (!Number.isSafeInteger(outputTokenCount) || outputTokenCount <= 0)
    return unsupported("missing-turn-usage");
  if (!providerID || !modelID) return unsupported("invalid-or-missing-model-attribution");
  if (!modelMetrics.length) notes.push("No matching Model footer; the snapshot's configured model is assumed");
  const result = estimate({ providerID, modelID, outputTokenCount, config: cfg });
  if (result.status !== "estimated") return result;
  result.assumptions.notes.push(...notes);
  return {
    ...result,
    version: 3,
    providerID,
    modelID,
    attribution: "acp-prompt-response-usage",
    timing: "ecologits-token-derived-latency",
  };
}

export function createCollector({ store = createStore(), warn = console.warn, readSnapshot = refreshAgent, config } = {}) {
  const safe = (handler) => async (event, context) => {
    try {
      const { agent, turnId } = event;
      if (!validID(agent?.id) || !validID(turnId) || agent.provider === "router") return;
      const cfg = resolveConfig(config);
      const key = createHash("sha256").update(JSON.stringify(["turn", agent.id, turnId])).digest("hex");
      const knownHarness = agent.provider === "opencode" || Boolean(resolveUsageProvider(agent.provider, cfg));
      const harness = knownHarness ? agent.provider : (validID(agent.provider) ? agent.provider : "other");
      await handler(event, context, { version: 1, key, sessionID: agent.id, harness, recordedAt: new Date().toISOString() }, cfg);
    } catch {
      try { warn("EcoLogits could not record a Paseo turn (details suppressed)."); } catch {}
    }
  };
  return {
    before: safe(async (_event, _context, row) => {
      await store.put("starts", row.key, row);
    }),
    after: safe(async (event, context, row, cfg) => {
      if (await store.get("records", row.key)) return;
      let result;
      if (event.outcome?.kind !== "completed") result = unsupported("turn-not-completed");
      else if (row.harness === "opencode") {
        try {
          const page = await refetchTurn(event.agent, context);
          result = measure(page.entries, event.turnId, cfg);
        } catch {
          result = unsupported("turn-timeline-unavailable");
        }
      } else if (resolveUsageProvider(row.harness, cfg)) {
        result = await measureUsage(event, context, row.harness, readSnapshot, cfg);
      } else {
        result = unsupported("harness-not-supported");
      }
      await store.put("records", row.key, { ...row, ...result });
    }),
  };
}
