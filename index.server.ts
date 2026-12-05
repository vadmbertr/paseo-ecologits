import type { PluginServerContext } from "@getpaseo/plugin/server";
import { contributeServer } from "./server/plugin.mjs";
import { ecologitsReportRpc } from "./shared/contracts.mjs";

// Paseo discovers and bundles this server contribution automatically.
// It returns a cleanup function so Paseo registers all hooks and RPCs.
export default function contribute(server: PluginServerContext) {
  return contributeServer(server, { reportRpc: ecologitsReportRpc });
}
