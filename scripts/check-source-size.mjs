import { readFile, readdir } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const policyPath = join(repositoryRoot, "config/source-size-allowlist.json");
const policy = JSON.parse(await readFile(policyPath, "utf8"));
const sourceExtensions = new Set([
  ".css",
  ".kt",
  ".mjs",
  ".ps1",
  ".rs",
  ".svelte",
  ".ts",
]);
const ignoredDirectories = new Set(["dist", "gen", "node_modules", "target"]);
const violations = [];
const today = new Date().toISOString().slice(0, 10);

for (const [repositoryPath, allowance] of Object.entries(policy)) {
  if (
    !allowance ||
    !Number.isInteger(allowance.maxLines) ||
    allowance.maxLines <= 800 ||
    typeof allowance.owner !== "string" ||
    !allowance.owner.trim() ||
    typeof allowance.splitPlan !== "string" ||
    !allowance.splitPlan.trim() ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(allowance.reviewBy ?? "") ||
    Number.isNaN(Date.parse(`${allowance.reviewBy}T00:00:00Z`))
  ) {
    violations.push(`${repositoryPath}: malformed source-size allowance`);
  } else if (allowance.reviewBy < today) {
    violations.push(
      `${repositoryPath}: source-size allowance expired on ${allowance.reviewBy}`,
    );
  }
}

for (const path of await sourceFiles(repositoryRoot)) {
  const repositoryPath = relative(repositoryRoot, path).split(sep).join("/");
  const lines = lineCount(await readFile(path, "utf8"));
  const allowance = policy[repositoryPath];
  if (lines > 800 && !allowance) {
    violations.push(
      `${repositoryPath}: ${lines} lines; add a split plan before merging`,
    );
    continue;
  }
  if (allowance && lines > allowance.maxLines) {
    violations.push(
      `${repositoryPath}: ${lines} lines exceeds its temporary ${allowance.maxLines}-line ceiling`,
    );
  }
}

if (violations.length > 0) {
  process.stderr.write(`${violations.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Source-size policy passed.\n");
}

async function sourceFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".github") continue;
    if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await sourceFiles(path)));
    } else if (
      sourceExtensions.has(extname(entry.name)) ||
      entry.name === "run.sh"
    ) {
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
