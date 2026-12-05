// SPDX-License-Identifier: Apache-2.0
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { electricityMixes, PROVIDER_CONFIG_MAP } from "@ecologits/ecologits.js";

const validKey = (s) => typeof s === "string" && /^[a-zA-Z0-9_.:/-]{1,256}$/.test(s);
const posFinite = (n) => typeof n === "number" && Number.isFinite(n) && n > 0;
const nonnegFinite = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;
const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function parseRangeOrNumber(v, minAllowed = 0) {
  if (typeof v === "number" && Number.isFinite(v) && v >= minAllowed) return v;
  if (isPlainObject(v) && nonnegFinite(v.min) && nonnegFinite(v.max) && v.min >= minAllowed && v.min <= v.max) {
    return { min: v.min, max: v.max };
  }
  return undefined;
}

function parseModelSpec(raw) {
  if (typeof raw === "string") {
    const slash = raw.indexOf("/");
    if (slash <= 0 || slash === raw.length - 1) return undefined;
    const catalogProvider = raw.slice(0, slash);
    const catalogName = raw.slice(slash + 1);
    if (!validKey(catalogProvider) || !validKey(catalogName)) return undefined;
    return { catalogProvider, catalogName };
  }
  if (Array.isArray(raw) && (raw.length === 1 || raw.length === 2)) {
    const total = raw[0];
    const active = raw.length === 2 ? raw[1] : raw[0];
    if (!posFinite(total) || !posFinite(active) || active > total) return undefined;
    return { parameters: { total, active }, warnings: [] };
  }
  if (isPlainObject(raw)) {
    if (typeof raw.catalog === "string") return parseModelSpec(raw.catalog);
    const params = isPlainObject(raw.parameters) ? raw.parameters : raw;
    const total = params.total;
    const active = params.active ?? params.total;
    if (!posFinite(total) || !posFinite(active) || active > total) return undefined;
    const warnings = Array.isArray(raw.warnings)
      ? raw.warnings.filter((w) => typeof w === "string" && w.length > 0)
      : [];
    return { parameters: { total, active }, warnings };
  }
  return undefined;
}

function parseProviderSpec(raw) {
  if (!isPlainObject(raw)) return undefined;
  const catalogProvider = typeof raw.catalogProvider === "string" && Object.hasOwn(PROVIDER_CONFIG_MAP, raw.catalogProvider)
    ? raw.catalogProvider
    : undefined;
  const defaults = catalogProvider ? PROVIDER_CONFIG_MAP[catalogProvider] : undefined;
  const zone = typeof raw.zone === "string" ? raw.zone.trim() : defaults?.datacenterLocation;
  if (!zone || !electricityMixes.findElectricityMix(zone)) return undefined;
  const pue = raw.pue !== undefined ? parseRangeOrNumber(raw.pue, 1) : defaults?.datacenterPue;
  const wue = raw.wue !== undefined ? parseRangeOrNumber(raw.wue, 0) : defaults?.datacenterWue;
  if (pue === undefined || wue === undefined) return undefined;
  return { catalogProvider, zone, pue, wue };
}

export function normalizeCustomConfig(raw) {
  const empty = {
    providers: new Map(),
    harnesses: new Map(),
    aliases: new Map(),
    models: new Map(),
  };
  if (!isPlainObject(raw)) return empty;

  if (isPlainObject(raw.providers)) {
    for (const [id, value] of Object.entries(raw.providers)) {
      if (!validKey(id)) continue;
      const parsed = parseProviderSpec(value);
      if (parsed) empty.providers.set(id, parsed);
    }
  }

  if (isPlainObject(raw.harnesses)) {
    for (const [harness, providerID] of Object.entries(raw.harnesses)) {
      if (validKey(harness) && validKey(providerID)) {
        empty.harnesses.set(harness, providerID);
      }
    }
  }

  if (isPlainObject(raw.aliases)) {
    for (const [k, v] of Object.entries(raw.aliases)) {
      if (typeof v === "string" && validKey(v)) {
        const slash = k.indexOf("/");
        if (slash > 0 && slash < k.length - 1) {
          const prov = k.slice(0, slash);
          const from = k.slice(slash + 1);
          if (validKey(prov) && validKey(from)) empty.aliases.set(`${prov}/${from}`, v);
        }
      } else if (validKey(k) && isPlainObject(v)) {
        for (const [from, to] of Object.entries(v)) {
          if (validKey(from) && validKey(to)) empty.aliases.set(`${k}/${from}`, to);
        }
      }
    }
  }

  if (isPlainObject(raw.models)) {
    for (const [key, value] of Object.entries(raw.models)) {
      const slash = key.indexOf("/");
      if (slash <= 0 || slash === key.length - 1) continue;
      const prov = key.slice(0, slash);
      const mod = key.slice(slash + 1);
      if (!validKey(prov) || !validKey(mod)) continue;
      const spec = parseModelSpec(value);
      if (spec) empty.models.set(`${prov}/${mod}`, spec);
    }
  }

  return empty;
}

export function resolveConfigPaths(env = process.env) {
  const explicit = env.PASEO_ECOLOGITS_MODELS?.trim();
  if (explicit) return [explicit];
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), ".config");
  const dir = join(xdgConfig, "paseo-ecologits");
  return [join(dir, "models.json"), join(dir, "model.json")];
}

let cachedPath = null;
let cachedMtime = -1;
let cachedConfig = null;
const EMPTY_CONFIG = normalizeCustomConfig(null);

export function loadCustomConfig({ env = process.env, filePath } = {}) {
  const candidates = filePath ? [filePath] : resolveConfigPaths(env);
  for (const candidate of candidates) {
    let st;
    try {
      st = statSync(candidate);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      return EMPTY_CONFIG;
    }
    if (!st.isFile()) continue;
    if (cachedConfig && cachedPath === candidate && cachedMtime === st.mtimeMs) {
      return cachedConfig;
    }
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8"));
      cachedPath = candidate;
      cachedMtime = st.mtimeMs;
      cachedConfig = normalizeCustomConfig(parsed);
      return cachedConfig;
    } catch {
      return EMPTY_CONFIG;
    }
  }
  return EMPTY_CONFIG;
}
