#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { buildReport } from "../server/report.mjs";

export async function main(argv = process.argv.slice(2)) {
  if (argv.length > 0) {
    console.error("Usage: paseo-ecologits-report");
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(await buildReport(), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Unable to read emissions data.");
    process.exitCode = 1;
  });
}
