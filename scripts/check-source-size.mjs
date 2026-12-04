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
  ".gradle",
  ".kt",
  ".kts",
  ".mjs",
  ".ps1",
  ".rs",
  ".sh",
  ".svelte",
  ".ts",
]);
const ignoredDirectories = new Set([
  "coverage",
  "dist",
  "node_modules",
  "playwright-report",
  "target",
  "test-results",
]);
const android = "apps/client/src-tauri/gen/android";
const generatedPaths = new Set([
  "apps/client/src/lib/generated/protocol.d.ts",
  "apps/client/src-tauri/gen/schemas",
  `${android}/build`,
  `${android}/app/build`,
  `${android}/buildSrc/build`,
  `${android}/app/src/main/assets/_up_`,
  `${android}/app/src/main/java/app/securecomms/client/generated`,
  `${android}/app/tauri.build.gradle.kts`,
  `${android}/tauri.settings.gradle`,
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
  if (
    !sourceExtensions.has(extname(path)) ||
    generatedPaths.has(repositoryPath)
  )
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
      if (
        generatedPaths.has(relative(repositoryRoot, path).split(sep).join("/"))
      )
        continue;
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
