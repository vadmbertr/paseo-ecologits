import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createCollector } from "../server/collector.mjs";

// Real OpenCode V2 timeline pages captured from Paseo 0.17.4, with all text redacted.
const page = (name) => {
  const { entries, ...rest } = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")).page;
  return { ...rest, entries: entries.map((entry) => ({ ...entry, turnId: "turn-1" })) };
};
const agentTurn = () => page("agent-message-turn");
const userTurn = () => page("user-message-turn");

const memoryStore = () => {
  const rows = new Map();
  return {
    put: async (kind, key, row) => void rows.set(`${kind}:${key}`, row),
    get: async (kind, key) => rows.get(`${kind}:${key}`),
    records: () => [...rows].filter(([k]) => k.startsWith("records:")).map(([, v]) => v),
  };
};
const agent = { id: "agent-1", provider: "opencode" };
const context = (timelinePage) => ({
  paseo: { agents: { ref: () => ({ timeline: { refetch: async () => timelinePage } }) } },
});
const event = { agent, turnId: "turn-1", outcome: { kind: "completed" } };

/** Runs one turn through both hooks and returns the terminal record. */
async function record(timelinePage, store = memoryStore()) {
  const collector = createCollector({ store, warn: () => assert.fail("unexpected warning") });
  await collector.before(event, context(timelinePage));
  await collector.after(event, context(timelinePage));
  return store.records().at(-1);
}

test("a user-typed prompt is estimated with multi-criteria bounds", async () => {
  const row = await record(userTurn());
  assert.equal(row.status, "estimated");
  assert.equal(row.prompt, "user_message");
  assert.equal(row.providerID, "mistral");
  assert.equal(row.modelID, "mistral-small-latest");
  assert.equal(row.generationTokens, 17);
  assert.equal(row.latencySeconds, 3.1);
  assert.ok(row.waterLiters.max > 0);
  assert.ok(row.adpeGramsSb.max > 0);
});

test("a prompt Paseo delivers for another agent is estimated the same way", async () => {
  const row = await record(agentTurn());
  assert.equal(row.status, "estimated");
  assert.equal(row.prompt, "agent_message");
  assert.equal(row.providerID, "mistral");
  assert.equal(row.modelID, "mistral-small-latest");
  assert.equal(row.generationTokens, 18);
  assert.equal(row.timing, "opencode-rounded-tool-free-step-model-time-proxy");
});

test("a model tool call in the turn still disqualifies it", async () => {
  const entries = structuredClone(agentTurn()).entries;
  const call = { ...structuredClone(entries[0]), item: { type: "tool_call", callId: "call_1", name: "read" } };
  entries.splice(2, 0, call);
  const row = await record({ entries });
  assert.equal(row.status, "unsupported");
  assert.equal(row.reason, "opencode-tool-step-timing-unverified");
});

test("exactly one prompt is required, and only Paseo's own agent_message call counts", async () => {
  const both = structuredClone(agentTurn()).entries;
  both.unshift({ ...structuredClone(both[0]), item: { type: "user_message", messageId: "msg_1" } });
  assert.equal((await record({ entries: both })).reason, "opencode-unverified-step-boundary");

  const foreign = structuredClone(agentTurn()).entries;
  foreign[0] = { ...foreign[0], item: { ...foreign[0].item, callId: "call_1" } };
  assert.equal((await record({ entries: foreign })).reason, "opencode-unverified-step-boundary");
});

test("a turn is recorded once", async () => {
  const store = memoryStore();
  await record(userTurn(), store);
  await record(userTurn(), store);
  assert.equal(store.records().length, 1);
});

const modelPage = (model) => ({ entries: [
  { turnId: "old-turn", turnMetrics: [{ label: "Model", value: "old-model" }] },
  { turnId: "turn-1", turnMetrics: model ? [{ label: "Model", value: model }] : [] },
] });

test("Mistral Vibe uses ACP turn usage and canonicalizes zai-glm-5-3-flash-vibe-free to zai-glm-5-3-flash", async () => {
  const store = memoryStore();
  const collector = createCollector({ store });
  const acpEvent = { ...event, agent: { ...agent, provider: "vibe" } };
  const acpContext = { paseo: { agents: { ref: (id) => {
    assert.equal(id, agent.id);
    return {
      refresh: async () => ({ agent: { model: "zai-glm-5-3-flash-vibe-free", lastUsage: { outputTokens: 123 } } }),
      timeline: { refetch: async () => modelPage() },
    };
  } } } };
  await collector.before(acpEvent, acpContext);
  await collector.after(acpEvent, acpContext);
  const [row] = store.records();
  assert.equal(row.status, "estimated");
  assert.equal(row.harness, "vibe");
  assert.equal(row.providerID, "mistral");
  assert.equal(row.modelID, "zai-glm-5-3-flash");
  assert.equal(row.attribution, "acp-prompt-response-usage");
  assert.equal(row.generationTokens, 123);
  assert.equal(Object.hasOwn(row, "latencySeconds"), false);
});

test("missing ACP usage stays unsupported", async () => {
  const store = memoryStore();
  const collector = createCollector({ store, readSnapshot: async () => ({ lastUsage: { outputTokens: 0 } }) });
  await collector.after({ ...event, agent: { ...agent, provider: "vibe" } }, context(modelPage("mistral-large-4-0")));
  assert.equal(store.records()[0].reason, "missing-turn-usage");
});

test("unsupported harnesses are marked harness-not-supported", async () => {
  const store = memoryStore();
  const collector = createCollector({ store });
  await collector.after({ ...event, agent: { ...agent, provider: "unknown-harness" } }, context(modelPage()));
  assert.equal(store.records()[0].reason, "harness-not-supported");
});

test("auto-recognizes Claude ACP turns and custom models.json harnesses", async () => {
  const store = memoryStore();
  const collector = createCollector({
    store,
    config: {
      harnesses: { "custom-acp": "openai" },
      models: { "openai/gpt-custom-1": [200, 40] },
    },
  });
  const claudeEvent = { ...event, turnId: "turn-c", agent: { ...agent, provider: "claude" } };
  const claudeCtx = { paseo: { agents: { ref: () => ({
    refresh: async () => ({ agent: { model: "claude-sonnet-4-6-20260514", lastUsage: { outputTokens: 250 } } }),
    timeline: { refetch: async () => modelPage() },
  }) } } };
  await collector.before(claudeEvent, claudeCtx);
  await collector.after(claudeEvent, claudeCtx);

  const customEvent = { ...event, turnId: "turn-x", agent: { ...agent, provider: "custom-acp" } };
  const customCtx = { paseo: { agents: { ref: () => ({
    refresh: async () => ({ agent: { model: "gpt-custom-1", lastUsage: { outputTokens: 80 } } }),
    timeline: { refetch: async () => modelPage() },
  }) } } };
  await collector.before(customEvent, customCtx);
  await collector.after(customEvent, customCtx);

  const [claudeRow, customRow] = store.records();
  assert.equal(claudeRow.status, "estimated");
  assert.equal(claudeRow.providerID, "anthropic");
  assert.equal(claudeRow.assumptions.catalog, "anthropic/claude-sonnet-4-6");
  assert.equal(customRow.status, "estimated");
  assert.equal(customRow.providerID, "openai");
  assert.equal(customRow.modelID, "gpt-custom-1");
});
