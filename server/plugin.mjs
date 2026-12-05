import { createCollector } from "./collector.mjs";
import { buildReport } from "./report.mjs";

export function contributeServer(server, { reportRpc, store } = {}) {
  const collector = createCollector(store ? { store } : {});
  server.addHook("agent.turn.before", collector.before);
  server.addHook("agent.turn.after", collector.after);
  if (reportRpc) {
    server.handle(reportRpc, async () => await buildReport(store ? { store } : {}));
  }
  return () => {};
}
