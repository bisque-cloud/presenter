#!/usr/bin/env node
// Prints choices/languages.json: every language a narration voice speaks,
// each once, alphabetical by name, from `bisque-voice engines --json`.
//
// An engine lists a language per variant it speaks ("English (US)" en-US,
// "English (UK)" en-GB). Variants become one language under the name before
// its parenthesis; a language listed under more than one tag takes the tag's
// language alone (en), and one listed under one tag keeps it (fr-FR).
//
//   node scripts/list-languages.mjs > choices/languages.json
import { execFileSync } from "node:child_process";

export function languagesOf(engines) {
  const tags = new Map();
  for (const engine of engines) {
    for (const { tag, name } of engine.languages ?? []) {
      if (typeof tag !== "string" || typeof name !== "string") continue;
      const base = name.replace(/\s*\(.*\)\s*$/, "").trim();
      if (!tags.has(base)) tags.set(base, new Set());
      tags.get(base).add(tag);
    }
  }
  return [...tags]
    .map(([name, set]) => ({
      tag: set.size === 1 ? [...set][0] : [...set][0].split("-")[0],
      name,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const engines = JSON.parse(
    execFileSync("bisque-voice", ["engines", "--json"], { encoding: "utf8" }),
  );
  const rows = languagesOf(engines).map((row) => `  ${JSON.stringify(row)}`);
  process.stdout.write(`[\n${rows.join(",\n")}\n]\n`);
}
