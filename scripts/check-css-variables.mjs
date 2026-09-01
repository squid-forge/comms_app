import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const clientSourceRoot = join(repositoryRoot, "apps/client/src");
const stylesheetExtensions = new Set([".css", ".svelte"]);

async function collectStylesheets(directory) {
  const collected = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      collected.push(...(await collectStylesheets(path)));
      continue;
    }
    const extension = entry.name.slice(entry.name.lastIndexOf("."));
    if (stylesheetExtensions.has(extension))
      collected.push(await readFile(path, "utf8"));
  }
  return collected;
}

const declared = new Set();
const referenced = new Set();
for (const source of await collectStylesheets(clientSourceRoot)) {
  for (const declaration of source.matchAll(/--[a-z][a-z0-9-]*(?=\s*:)/gu))
    declared.add(declaration[0]);
  for (const reference of source.matchAll(/var\((--[a-z][a-z0-9-]*)/gu))
    referenced.add(reference[1]);
}

const violations = [...referenced]
  .filter((name) => !declared.has(name))
  .sort()
  .map((name) => `var(${name}) is referenced but never declared in src`);

if (violations.length > 0) {
  process.stderr.write(`${violations.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(
    "CSS custom property baseline passed (no undefined variables).\n",
  );
}
