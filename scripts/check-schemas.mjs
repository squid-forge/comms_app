import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const openApi = await readJson("schemas/openapi.json");
const protocol = await readJson("schemas/protocol.schema.json");
const runtime = await readFile(
  join(repositoryRoot, "crates/backend/src/server/runtime.rs"),
  "utf8",
);
const rustSources = Object.fromEntries(
  await Promise.all(
    [
      "crates/backend/src/applets/chat.rs",
      "crates/backend/src/applets/file_transfer/control.rs",
      "crates/backend/src/applets/file_transfer/protocol.rs",
      "crates/backend/src/applets/iroh_media.rs",
      "crates/backend/src/domain/state_files.rs",
      "crates/backend/src/domain/state_types.rs",
      "crates/backend/src/web/app.rs",
      "crates/backend/src/web/contacts.rs",
      "crates/backend/src/web/messages.rs",
    ].map(async (path) => [
      path,
      await readFile(join(repositoryRoot, path), "utf8"),
    ]),
  ),
);

if (openApi.openapi !== "3.2.0") {
  throw new Error("schemas/openapi.json must use OpenAPI 3.2.0");
}
if (protocol.$schema !== "https://json-schema.org/draft/2020-12/schema") {
  throw new Error(
    "schemas/protocol.schema.json must use JSON Schema Draft 2020-12",
  );
}
if (!openApi.paths || !openApi.components || !protocol.$defs) {
  throw new Error(
    "API and protocol schemas must include paths, components, and definitions",
  );
}

const routerOperations = extractRouterOperations(runtime);
assertSamePaths([...routerOperations.keys()], Object.keys(openApi.paths));
assertSameOperations(routerOperations, openApi.paths);
assertResolvableReferences(openApi, "openapi.json");
assertResolvableReferences(protocol, "protocol.schema.json");
assertUniqueOperationIds(openApi.paths);
assertClosedBoundedRequestSchemas();
assertRustContracts();

if (routerOperations.size === 0) {
  throw new Error("No Axum routes were found in server/runtime.rs");
}

process.stdout.write("Schema baseline passed.\n");

async function readJson(repositoryPath) {
  const path = join(repositoryRoot, repositoryPath);
  return JSON.parse(await readFile(path, "utf8"));
}

function assertSamePaths(routerPaths, documentedPaths) {
  const router = new Map(routerPaths.map((path) => [path, path]));
  const documented = new Map(documentedPaths.map((path) => [path, path]));
  const undocumented = [...router]
    .filter(([path]) => !documented.has(path))
    .map(([, path]) => path);
  const stale = [...documented]
    .filter(([path]) => !router.has(path))
    .map(([, path]) => path);
  if (undocumented.length > 0 || stale.length > 0) {
    throw new Error(
      [
        undocumented.length > 0
          ? `OpenAPI is missing router paths: ${undocumented.join(", ")}`
          : "",
        stale.length > 0 ? `OpenAPI has stale paths: ${stale.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
}

function extractRouterOperations(source) {
  const operations = new Map();
  const marker = ".route(";
  let cursor = 0;
  while ((cursor = source.indexOf(marker, cursor)) >= 0) {
    const open = cursor + marker.length - 1;
    const close = matchingParenthesis(source, open);
    const call = source.slice(open + 1, close);
    const path = call.match(/^\s*"([^"]+)"/u)?.[1];
    if (!path) throw new Error("Axum route path must be a static string");
    const methods = new Set(
      [...call.matchAll(/\b(delete|get|patch|post|put)\s*\(/gu)].map(
        (match) => match[1],
      ),
    );
    if (methods.size === 0) {
      throw new Error(`Axum route has no recognized method: ${path}`);
    }
    operations.set(path, methods);
    cursor = close + 1;
  }
  return operations;
}

function matchingParenthesis(source, open) {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"') {
      quoted = true;
      continue;
    }
    if (character === "(") depth += 1;
    if (character === ")") depth -= 1;
    if (depth === 0) return index;
  }
  throw new Error("Axum route declaration has an unmatched parenthesis");
}

function assertSameOperations(router, documentedPaths) {
  const httpMethods = new Set(["delete", "get", "patch", "post", "put"]);
  for (const [path, routeMethods] of router) {
    const documented = new Set(
      Object.keys(documentedPaths[path] ?? {}).filter((method) =>
        httpMethods.has(method),
      ),
    );
    const missing = [...routeMethods].filter(
      (method) => !documented.has(method),
    );
    const stale = [...documented].filter((method) => !routeMethods.has(method));
    if (missing.length || stale.length) {
      throw new Error(
        `OpenAPI methods differ for ${path}; undocumented: ${missing.join(", ") || "none"}; stale: ${stale.join(", ") || "none"}`,
      );
    }
  }
}

function assertClosedBoundedRequestSchemas() {
  for (const [path, pathItem] of Object.entries(openApi.paths)) {
    for (const [method, operation] of Object.entries(pathItem)) {
      const schema =
        operation?.requestBody?.content?.["application/json"]?.schema;
      if (!schema) continue;
      assertClosedBoundedSchema(
        schema,
        `${method.toUpperCase()} ${path}`,
        new Set(),
      );
    }
  }
}

function assertClosedBoundedSchema(schema, location, seen) {
  if (!schema || typeof schema !== "object") return;
  if (schema.$ref) {
    if (seen.has(schema.$ref)) return;
    const nextSeen = new Set(seen).add(schema.$ref);
    assertClosedBoundedSchema(resolveSchema(schema), location, nextSeen);
    return;
  }
  const types = new Set(
    Array.isArray(schema.type) ? schema.type : [schema.type],
  );
  if (types.has("object") || schema.properties) {
    if (schema.additionalProperties !== false) {
      throw new Error(`${location} contains an open request object schema`);
    }
    for (const [field, child] of Object.entries(schema.properties ?? {})) {
      assertClosedBoundedSchema(child, `${location}.${field}`, seen);
    }
  }
  if (types.has("array")) {
    if (!Number.isInteger(schema.maxItems)) {
      throw new Error(`${location} contains an unbounded request array`);
    }
    assertClosedBoundedSchema(schema.items, `${location}[]`, seen);
  }
  if (
    types.has("string") &&
    schema.const === undefined &&
    !Array.isArray(schema.enum) &&
    !Number.isInteger(schema.maxLength)
  ) {
    throw new Error(`${location} contains an unbounded request string`);
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"]) {
    for (const child of schema[keyword] ?? []) {
      assertClosedBoundedSchema(child, location, seen);
    }
  }
}

function resolveSchema(schema) {
  if (!schema?.$ref) return schema;
  const [resource = "", fragment = ""] = schema.$ref.split("#", 2);
  const documents = {
    "": openApi,
    "openapi.json": openApi,
    "protocol.schema.json": protocol,
  };
  const documentKey =
    resource || (fragment.startsWith("/$defs/") ? "protocol.schema.json" : "");
  let target = documents[documentKey];
  if (!target) throw new Error(`Unsupported schema resource: ${resource}`);
  for (const token of fragment.split("/").slice(1)) {
    const key = decodeURIComponent(token)
      .replaceAll("~1", "/")
      .replaceAll("~0", "~");
    target = target?.[key];
  }
  if (!target) throw new Error(`Unresolved schema reference: ${schema.$ref}`);
  return target;
}

function assertRustContracts() {
  const named = (name) => openApi.components.schemas[name];
  const operation = (operationId) => {
    for (const path of Object.values(openApi.paths)) {
      for (const candidate of Object.values(path)) {
        if (candidate?.operationId !== operationId) continue;
        return resolveSchema(
          candidate.requestBody?.content?.["application/json"]?.schema,
        );
      }
    }
    throw new Error(`OpenAPI request operation is missing: ${operationId}`);
  };
  const contracts = [
    [
      named("BootstrapExchange"),
      "crates/backend/src/web/app.rs",
      "BootstrapExchangeInput",
    ],
    [
      named("PeerLink"),
      "crates/backend/src/domain/state_types.rs",
      "PeerLinkInput",
    ],
    [
      named("PeerVerification"),
      "crates/backend/src/domain/state_types.rs",
      "PeerVerificationInput",
    ],
    [
      named("IdentityUpdate"),
      "crates/backend/src/domain/state_types.rs",
      "DisplayNameUpdate",
    ],
    [
      named("ContactsUpdate"),
      "crates/backend/src/web/contacts.rs",
      "ContactsUpdate",
    ],
    [named("ChatInput"), "crates/backend/src/applets/chat.rs", "ChatInput"],
    [
      named("FileTransferStart"),
      "crates/backend/src/domain/state_files.rs",
      "FileTransferStartInput",
    ],
    [
      named("FileNoteInput"),
      "crates/backend/src/web/messages.rs",
      "FileNoteRequest",
    ],
    [
      named("FileChunkBatch"),
      "crates/backend/src/applets/file_transfer/protocol.rs",
      "FileChunkBatchInput",
    ],
    [
      named("EncryptedSave"),
      "crates/backend/src/domain/state_types.rs",
      "SaveConversationInput",
    ],
    [
      named("FileSave"),
      "crates/backend/src/domain/state_files.rs",
      "SaveFileInput",
    ],
    [
      named("MediaControlInput"),
      "crates/backend/src/applets/iroh_media.rs",
      "IrohMediaControlInput",
    ],
    [
      operation("deliverStagedFileTransfer"),
      "crates/backend/src/domain/state_files.rs",
      "FileTransferDeliverInput",
    ],
    [
      operation("controlFileTransfer"),
      "crates/backend/src/applets/file_transfer/control.rs",
      "FileTransferControl",
    ],
    [
      operation("sendMediaPacketBatch"),
      "crates/backend/src/applets/iroh_media.rs",
      "IrohMediaPacketBatchInput",
    ],
  ];
  for (const [schema, path, structName] of contracts) {
    assertRustStructMatchesSchema(schema, rustSources[path], structName, true);
  }
  assertRustStructMatchesSchema(
    named("FileTransferAllocation"),
    rustSources["crates/backend/src/domain/state_files.rs"],
    "FileTransferStartResponse",
    false,
  );
  assertRustStructMatchesSchema(
    named("ContactsResponse"),
    rustSources["crates/backend/src/web/contacts.rs"],
    "ContactsResponse",
    false,
  );

  const chunkSchema = resolveSchema(
    named("FileChunkBatch").properties.chunks.items,
  );
  assertRustStructMatchesSchema(
    chunkSchema,
    rustSources["crates/backend/src/applets/file_transfer/protocol.rs"],
    "FileChunkInput",
    true,
  );
}

function assertRustStructMatchesSchema(schema, source, structName, input) {
  if (!schema || !source)
    throw new Error(`Contract source is missing for ${structName}`);
  const body = rustStructBody(source, structName);
  const declaration = source.slice(Math.max(0, body.start - 240), body.start);
  if (input && !declaration.includes("deny_unknown_fields")) {
    throw new Error(`${structName} must deny unknown request fields`);
  }
  const rustFields = new Map();
  const fieldPattern =
    /(?:pub(?:\(crate\))?\s+)?([a-z][a-z0-9_]*)\s*:\s*([^,\n]+),/gu;
  let previousEnd = 0;
  for (const match of body.text.matchAll(fieldPattern)) {
    const attributes = body.text.slice(previousEnd, match.index);
    rustFields.set(toCamelCase(match[1]), {
      optional:
        /#\[serde\([^\]]*default/u.test(attributes) ||
        /\bOption\s*</u.test(match[2]),
    });
    previousEnd = match.index + match[0].length;
  }
  const schemaFields = new Set(Object.keys(schema.properties ?? {}));
  const rustFieldNames = new Set(rustFields.keys());
  const missing = [...schemaFields].filter(
    (field) => !rustFieldNames.has(field),
  );
  const extra = [...rustFieldNames].filter((field) => !schemaFields.has(field));
  if (missing.length || extra.length) {
    throw new Error(
      `${structName} and OpenAPI fields differ; missing in Rust: ${missing.join(", ") || "none"}; missing in OpenAPI: ${extra.join(", ") || "none"}`,
    );
  }
  const required = new Set(schema.required ?? []);
  for (const [field, details] of rustFields) {
    if (input && details.optional === required.has(field)) {
      throw new Error(
        `${structName}.${field} optionality differs from OpenAPI required fields`,
      );
    }
    if (!input && !required.has(field)) {
      throw new Error(
        `${structName}.${field} response field must be required in OpenAPI`,
      );
    }
  }
}

function rustStructBody(source, structName) {
  const match = new RegExp(`\\bstruct\\s+${structName}\\s*\\{`, "u").exec(
    source,
  );
  if (!match) throw new Error(`Rust contract struct is missing: ${structName}`);
  const open = source.indexOf("{", match.index);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
    if (depth === 0) {
      return { start: match.index, text: source.slice(open + 1, index) };
    }
  }
  throw new Error(`Rust contract struct is unterminated: ${structName}`);
}

function toCamelCase(value) {
  return value.replace(/_([a-z0-9])/gu, (_, character) =>
    character.toUpperCase(),
  );
}

function assertResolvableReferences(value, documentName) {
  if (Array.isArray(value)) {
    value.forEach((entry) => assertResolvableReferences(entry, documentName));
    return;
  }
  if (!value || typeof value !== "object") return;
  if (typeof value.$ref === "string") {
    resolveReference(value.$ref, documentName);
  }
  Object.values(value).forEach((entry) =>
    assertResolvableReferences(entry, documentName),
  );
}

function resolveReference(reference, documentName) {
  const [resource = "", fragment = ""] = reference.split("#", 2);
  const targetName = resource || documentName;
  const documents = {
    "openapi.json": openApi,
    "protocol.schema.json": protocol,
  };
  let target = documents[targetName];
  if (!target) {
    throw new Error(
      `${documentName} references unsupported document ${targetName}`,
    );
  }
  for (const token of fragment.split("/").slice(1)) {
    const key = decodeURIComponent(token)
      .replaceAll("~1", "/")
      .replaceAll("~0", "~");
    if (!target || typeof target !== "object" || !(key in target)) {
      throw new Error(
        `${documentName} has an unresolved reference: ${reference}`,
      );
    }
    target = target[key];
  }
}

function assertUniqueOperationIds(paths) {
  const operationIds = new Set();
  const methods = new Set([
    "delete",
    "get",
    "head",
    "options",
    "patch",
    "post",
    "put",
    "trace",
  ]);
  for (const path of Object.values(paths)) {
    for (const [method, operation] of Object.entries(path)) {
      if (!methods.has(method)) continue;
      if (!operation.operationId || !operation.responses) {
        throw new Error(
          `OpenAPI ${method} operation lacks operationId or responses`,
        );
      }
      if (operationIds.has(operation.operationId)) {
        throw new Error(
          `Duplicate OpenAPI operationId: ${operation.operationId}`,
        );
      }
      operationIds.add(operation.operationId);
    }
  }
}
