import { readFile, readdir } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const clientSourceRoot = join(repositoryRoot, "apps/client/src");
const stylesheetExtensions = new Set([".css", ".svelte"]);
const customProperty = String.raw`--[A-Za-z_][A-Za-z0-9_-]*`;

function sourceLine(source, index) {
  return source.slice(0, index).split("\n").length;
}

function addDeclaration(declarations, name, line) {
  if (!declarations.has(name)) declarations.set(name, line);
}

function addDynamicUse(dynamicUses, source, match, message) {
  dynamicUses.push({ line: sourceLine(source, match.index), message });
}

function inspectSource(source) {
  const declarations = new Map();
  const references = [];
  const dynamicUses = [];

  const cssDeclarations = new RegExp(`(${customProperty})(?=\\s*:)`, "gu");
  for (const match of source.matchAll(cssDeclarations))
    addDeclaration(declarations, match[1], sourceLine(source, match.index));

  const styleDirectives = new RegExp(
    `\\bstyle:(${customProperty})(?=\\s*(?:=|\\|important\\b|/?>))`,
    "gu",
  );
  for (const match of source.matchAll(styleDirectives))
    addDeclaration(declarations, match[1], sourceLine(source, match.index));

  const objectDeclarations = /["'`](--[A-Za-z_][A-Za-z0-9_-]*)["'`]\s*:/gu;
  for (const match of source.matchAll(objectDeclarations))
    addDeclaration(declarations, match[1], sourceLine(source, match.index));

  const setPropertyCalls = /\.style\s*\.\s*setProperty\s*\(\s*([^,\n\r)]+)/gu;
  for (const match of source.matchAll(setPropertyCalls)) {
    const argument = match[1].trim();
    const literal = argument.match(/^(["'`])([^"'`]*)\1$/u);
    if (literal && !literal[2].includes("${")) {
      if (new RegExp(`^${customProperty}$`, "u").test(literal[2]))
        addDeclaration(
          declarations,
          literal[2],
          sourceLine(source, match.index),
        );
      continue;
    }
    addDynamicUse(
      dynamicUses,
      source,
      match,
      "dynamic style.setProperty name cannot be checked; use a literal property name",
    );
  }

  const cssReferences = new RegExp(
    `var\\(\\s*(${customProperty})\\s*([,)])`,
    "gu",
  );
  for (const match of source.matchAll(cssReferences)) {
    references.push({
      name: match[1],
      line: sourceLine(source, match.index),
      hasFallback: match[2] === ",",
    });
  }

  for (const match of source.matchAll(
    /\bstyle\s*=\s*\{\s*[A-Za-z_$][\w$]*(?:\.[\w$]+)*\s*\}/gu,
  ))
    addDynamicUse(
      dynamicUses,
      source,
      match,
      "dynamic style attribute cannot be checked; use style:property directives",
    );

  for (const match of source.matchAll(/--\s*\$\{/gu))
    addDynamicUse(
      dynamicUses,
      source,
      match,
      "runtime-constructed CSS custom property name cannot be checked",
    );

  return { declarations, references, dynamicUses };
}

function importedCssPaths(file) {
  const imports = [];
  const cssImports =
    /(?:\bimport\s+|@import\s+(?:url\(\s*)?)["']([^"']+\.css)["']/gu;
  for (const match of file.source.matchAll(cssImports)) {
    if (match[1].startsWith("."))
      imports.push(resolve(dirname(file.path), match[1]));
  }
  return imports;
}

function displayPath(file) {
  return file.relativePath ?? file.path.split(sep).join("/");
}

function isGlobalStylesheet(file) {
  if (typeof file.global === "boolean") return file.global;
  return extname(file.path) === ".css" && dirname(displayPath(file)) === ".";
}

export function analyzeCssVariables(files) {
  const inspected = new Map(
    files.map((file) => [resolve(file.path), inspectSource(file.source)]),
  );
  const globalDeclarations = new Set();
  for (const file of files) {
    if (!isGlobalStylesheet(file)) continue;
    for (const name of inspected.get(resolve(file.path)).declarations.keys())
      globalDeclarations.add(name);
  }

  const violations = [];
  for (const file of files) {
    const facts = inspected.get(resolve(file.path));
    const available = new Set([
      ...globalDeclarations,
      ...facts.declarations.keys(),
    ]);
    for (const importedPath of importedCssPaths(file)) {
      const imported = inspected.get(importedPath);
      if (imported)
        for (const name of imported.declarations.keys()) available.add(name);
    }

    const unresolved = new Map();
    for (const reference of facts.references) {
      if (
        !reference.hasFallback &&
        !available.has(reference.name) &&
        !unresolved.has(reference.name)
      )
        unresolved.set(reference.name, reference.line);
    }
    for (const [name, line] of unresolved) {
      violations.push({
        file: displayPath(file),
        line,
        name,
        message: `var(${name}) is outside this file's CSS-variable scope`,
      });
    }
    for (const dynamicUse of facts.dynamicUses) {
      violations.push({
        file: displayPath(file),
        line: dynamicUse.line,
        name: null,
        message: dynamicUse.message,
      });
    }
  }

  return violations.sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      left.line - right.line ||
      left.message.localeCompare(right.message),
  );
}

async function collectStylesheets(directory) {
  const collected = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      collected.push(...(await collectStylesheets(path)));
      continue;
    }
    if (!stylesheetExtensions.has(extname(entry.name))) continue;
    collected.push({
      path,
      relativePath: relative(clientSourceRoot, path).split(sep).join("/"),
      source: await readFile(path, "utf8"),
    });
  }
  return collected;
}

export async function checkCssVariables(sourceRoot = clientSourceRoot) {
  return analyzeCssVariables(await collectStylesheets(sourceRoot));
}

async function main() {
  const violations = await checkCssVariables();
  if (violations.length > 0) {
    process.stderr.write(
      `${violations
        .map(({ file, line, message }) => `${file}:${line}: ${message}`)
        .join("\n")}\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    "CSS custom property scope passed (global tokens, components, and inline styles).\n",
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
