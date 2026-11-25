import { readFile, readdir } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const allowedDocuments = new Set([
  "AGENT.md",
  "AGENTS.md",
  "README.md",
  "SECURITY.md",
  "docs/ARCHITECTURE.md",
  "docs/RELEASE.md",
  "docs/SECURITY_REVIEW.md",
  "ISSUES.md",
]);
const sourceExtensions = new Set([
  ".css",
  ".kt",
  ".mjs",
  ".ps1",
  ".rs",
  ".svelte",
  ".ts",
]);
const ignoredDirectories = new Set([
  "coverage",
  "dist",
  "gen",
  "node_modules",
  "playwright-report",
  "target",
  "test-results",
]);
const residueSuffixes = [".bak", ".orig", ".rej"];
const violations = [];
for (const path of await maintainedFiles(repositoryRoot)) {
  const repositoryPath = relative(repositoryRoot, path).split(sep).join("/");
  if (extname(path) === ".md" && !allowedDocuments.has(repositoryPath)) {
    violations.push(
      `${repositoryPath}: consolidate maintained prose into ${[...allowedDocuments].join(", ")}`,
    );
  }
  if (residueSuffixes.some((suffix) => path.endsWith(suffix))) {
    violations.push(`${repositoryPath}: remove editor or patch residue`);
  }
  if (!sourceExtensions.has(extname(path)) && repositoryPath !== "run.sh")
    continue;
  const lines = lineCount(await readFile(path, "utf8"));
  if (lines > 800) {
    violations.push(
      `${repositoryPath}: ${lines} lines exceeds the 800-line ceiling`,
    );
  }
}

if (violations.length > 0) {
  process.stderr.write(`${violations.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Source policy passed.\n");
}

async function maintainedFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".github") continue;
    if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await maintainedFiles(path)));
    } else {
      files.push(path);
    }
  }
  return files;
}

function lineCount(contents) {
  if (contents.length === 0) return 0;
  return contents.endsWith("\n")
    ? contents.split("\n").length - 1
    : contents.split("\n").length;
}
