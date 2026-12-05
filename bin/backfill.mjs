#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { backfill, formatSummary } from "../server/backfill.mjs";

export async function main(argv = process.argv.slice(2)) {
  const options = new Map();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dry-run") options.set("--dry-run", true);
    else if (argv[i] === "--reestimate") options.set("--reestimate", true);
    else if ((argv[i] === "--db" || argv[i] === "--before") && argv[i + 1] !== undefined) options.set(argv[i], argv[++i]);
    else throw new Error("Usage: paseo-ecologits-backfill [--db <opencode.db>] [--before <ISO time>] [--reestimate] [--dry-run]");
  }
  console.log(formatSummary(await backfill({
    database: options.get("--db") ?? undefined,
    before: options.get("--before"),
    dryRun: options.has("--dry-run"),
    reestimate: options.has("--reestimate"),
  })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
