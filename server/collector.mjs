import { createHash } from "node:crypto";
import { canonicalModelID, estimate, validID } from "./estimator.mjs";
import { createStore } from "./storage.mjs";

const unsupported = (reason) => ({ status: "unsupported", reason });
const harnesses = new Set(["opencode", "vibe"]);
const timelineOptions = { direction: "tail", limit: 1, wholeTurns: true };
const usageProviders = new Map([["vibe", "mistral"]]);
const refreshAgent = async (agent, context) => (await context.paseo.agents.ref(agent.id).refresh()).agent;
const refetchTurn = (agent, context) => context.paseo.agents.ref(agent.id).timeline.refetch(timelineOptions);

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

// A turn opens with one prompt: typed by the user, or delivered by Paseo on another
// agent's behalf as a synthetic `agent_message` tool call. The model never invokes
// that call, so it is a prompt, not a tool step.
const agentMessage = (item) =>
  item.type === "tool_call" && item.name === "agent_message" &&
  typeof item.callId === "string" && item.callId.startsWith("paseo-agent-message:");
const promptId = (item) => agentMessage(item) ? item.callId : item.providerMessageId ?? item.messageId;

function measure(entries, turnId) {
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

  // V2 renders Steps only for >1; its Model label describes only the last step.
  if (metrics.has("Steps")) return unsupported("opencode-multistep-models-unverified");
  const prompts = turn.filter(({ item }) => item.type === "user_message" || agentMessage(item));
  const replies = turn.filter(({ item }) => item.type === "assistant_message");
  if (prompts.length !== 1 || !validID(promptId(prompts[0].item)) ||
      replies.length !== 1 || replies[0] !== footer || !validID(footer.item.messageId))
    return unsupported("opencode-unverified-step-boundary");
  // Response is only emitted with credible first-token/streamed timestamps and
  // no tool parts. Never use Elapsed or assume Model time excludes settlement
  // for tool turns: the displayed duration is rounded step time, not API time.
  if (metrics.has("Tool time") || turn.some(({ item }) => item.type === "tool_call" && !agentMessage(item)))
    return unsupported("opencode-tool-step-timing-unverified");
  const latencySeconds = durationSeconds(metrics.get("Model time"));
  if (!/^~[1-9]\d* tok\/s$/.test(metrics.get("Response")) || !latencySeconds)
    return unsupported("invalid-or-missing-timing");

  const model = /^([a-z0-9-]+)\/([a-zA-Z0-9_.:/-]+)(?: \([a-zA-Z0-9_.:-]+\))?$/.exec(metrics.get("Model"));
  if (!model) return unsupported("invalid-or-missing-model-attribution");
  const [, providerID, rawModelID] = model;
  const modelID = canonicalModelID(providerID, rawModelID);
  const result = estimate({ providerID, modelID, outputTokenCount, latencySeconds });
  if (result.status !== "estimated") return result;
  return {
    ...result, providerID, modelID, latencySeconds,
    prompt: agentMessage(prompts[0].item) ? "agent_message" : "user_message",
    timing: "opencode-rounded-tool-free-step-model-time-proxy",
    attribution: "opencode-single-visible-step-model",
  };
}

async function measureUsage(event, context, harness, readSnapshot) {
  const [snapshot, page] = await Promise.all([
    Promise.resolve().then(() => readSnapshot(event.agent, context)).catch(() => undefined),
    Promise.resolve().then(() => refetchTurn(event.agent, context)).catch(() => undefined),
  ]);
  const modelMetrics = (page?.entries ?? []).filter((row) => row.turnId === event.turnId)
    .flatMap((row) => (row.turnMetrics ?? []).filter(({ label }) => label === "Model"));
  if (modelMetrics.length > 1) return unsupported("invalid-or-missing-model-attribution");
  const overtaken = snapshot?.activeTurn?.turnId && snapshot.activeTurn.turnId !== event.turnId;
  const rawModelID = modelMetrics[0]?.value ?? (overtaken ? undefined : snapshot?.model);
  const providerID = usageProviders.get(harness);
  const modelID = rawModelID ? canonicalModelID(providerID, rawModelID) : undefined;
  const notes = [
    "No API latency reported; EcoLogits derives generation latency from output tokens, not turn wall time",
    "Uses the ACP prompt-response total exposed as Paseo lastUsage; Paseo may keep old usage if the provider omits it",
    "Paseo's ACP adapter drops thoughtTokens; thinking is undercounted if outputTokens excludes them",
  ];
  const outputTokenCount = overtaken ? undefined : snapshot?.lastUsage?.outputTokens;
  if (!Number.isSafeInteger(outputTokenCount) || outputTokenCount <= 0)
    return unsupported("missing-turn-usage");
  if (!modelID) return unsupported("invalid-or-missing-model-attribution");
  if (!modelMetrics.length) notes.push("No matching Model footer; the snapshot's configured model is assumed");
  const result = estimate({ providerID, modelID, outputTokenCount });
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

export function createCollector({ store = createStore(), warn = console.warn, readSnapshot = refreshAgent } = {}) {
  const safe = (handler) => async (event, context) => {
    try {
      const { agent, turnId } = event;
      // A null turn ID cannot safely be deduplicated; arbitrary hook fields never go to disk.
      // Skip virtual router wrapper turns; the backing concrete harness records actual emissions.
      if (!validID(agent?.id) || !validID(turnId) || agent.provider === "router") return;
      const key = createHash("sha256").update(JSON.stringify(["turn", agent.id, turnId])).digest("hex");
      const harness = harnesses.has(agent.provider) ? agent.provider : "other";
      await handler(event, context, { version: 1, key, sessionID: agent.id, harness, recordedAt: new Date().toISOString() });
    } catch {
      try { warn("EcoLogits could not record a Paseo turn (details suppressed)."); } catch {}
    }
  };
  return {
    before: safe(async (_event, _context, row) => {
      await store.put("starts", row.key, row);
    }),
    after: safe(async (event, context, row) => {
      if (await store.get("records", row.key)) return;
      let result;
      if (event.outcome?.kind !== "completed") result = unsupported("turn-not-completed");
      else if (usageProviders.has(row.harness))
        result = await measureUsage(event, context, row.harness, readSnapshot);
      else if (row.harness !== "opencode") result = unsupported("harness-not-supported");
      else {
        try {
          const page = await refetchTurn(event.agent, context);
          result = measure(page.entries, event.turnId);
        } catch {
          result = unsupported("turn-timeline-unavailable");
        }
      }
      await store.put("records", row.key, { ...row, ...result });
    }),
  };
}
