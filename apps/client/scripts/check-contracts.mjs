import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "json-schema-to-typescript";
import { format } from "prettier";

const clientRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const schemaPath = resolve(clientRoot, "../../schemas/protocol.schema.json");
const outputPath = resolve(clientRoot, "src/lib/generated/protocol.d.ts");
const schema = JSON.parse(await readFile(schemaPath, "utf8"));
const compiled = await compile(schema, "PeerPayload", {
  bannerComment:
    "// Generated from schemas/protocol.schema.json. Do not edit by hand.",
  additionalProperties: false,
  declareExternallyReferenced: true,
  enableConstEnums: false,
  unknownAny: true,
  unreachableDefinitions: true,
  cwd: dirname(schemaPath),
  style: {
    bracketSpacing: true,
    printWidth: 88,
    semi: true,
    singleQuote: false,
    tabWidth: 2,
    trailingComma: "all",
    useTabs: false,
  },
});
const generated = await format(compiled, { parser: "typescript" });

if (process.argv.includes("--write")) {
  await writeFile(outputPath, generated, { encoding: "utf8", flag: "w" });
  process.stdout.write("Generated peer protocol TypeScript declarations.\n");
} else {
  const current = await readFile(outputPath, "utf8").catch(() => "");
  if (current !== generated) {
    throw new Error(
      "Generated peer protocol declarations are stale; run npm run contracts:generate",
    );
  }
  process.stdout.write(
    "Generated peer protocol declarations match the schema.\n",
  );
}
