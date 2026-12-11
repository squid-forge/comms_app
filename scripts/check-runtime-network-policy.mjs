import { readFile, readdir } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const clientRoot = join(repositoryRoot, "apps/client");
const packageManifest = JSON.parse(
  await readFile(join(clientRoot, "package.json"), "utf8"),
);
const packageLock = JSON.parse(
  await readFile(join(clientRoot, "package-lock.json"), "utf8"),
);
const cargoManifest = await readFile(
  join(repositoryRoot, "Cargo.toml"),
  "utf8",
);
const cargoLock = await readFile(join(repositoryRoot, "Cargo.lock"), "utf8");
const clientSync = await readFile(
  join(clientRoot, "src/islands/stateSyncController.svelte.ts"),
  "utf8",
);
const clientMain = await readFile(join(clientRoot, "src/main.ts"), "utf8");
const clientBootstrap = await readFile(
  join(clientRoot, "src/bootstrap.ts"),
  "utf8",
);
const clientAppHtml = await readFile(join(clientRoot, "app.html"), "utf8");
const tauriConfig = JSON.parse(
  await readFile(join(clientRoot, "src-tauri/tauri.conf.json"), "utf8"),
);
const tauriCargoManifest = await readFile(
  join(clientRoot, "src-tauri/Cargo.toml"),
  "utf8",
);
const tauriCapabilities = await readCapabilities(
  join(clientRoot, "src-tauri/capabilities"),
);
const tauriBuild = await readFile(
  join(clientRoot, "src-tauri/build.rs"),
  "utf8",
);
const tauriLib = await readFile(
  join(clientRoot, "src-tauri/src/lib.rs"),
  "utf8",
);
const androidRoot = join(clientRoot, "src-tauri/gen/android/app/src/main");
const androidManifest = await readFile(
  join(androidRoot, "AndroidManifest.xml"),
  "utf8",
);
const androidActivity = await readFile(
  join(androidRoot, "java/app/securecomms/client/MainActivity.kt"),
  "utf8",
);
const androidMessaging = await readFile(
  join(androidRoot, "java/app/securecomms/client/MessagingService.kt"),
  "utf8",
);
const tauriNavigation = await readFile(
  join(clientRoot, "src-tauri/src/platform/navigation.rs"),
  "utf8",
);
const desktopWorkflow = await readFile(
  join(repositoryRoot, "scripts/run/workflow.sh"),
  "utf8",
);
const desktopRunner = await readFile(
  join(repositoryRoot, "scripts/run/desktop.sh"),
  "utf8",
);
const unixRunner = await readFile(join(repositoryRoot, "run.sh"), "utf8");
const runtime = await readFile(
  join(repositoryRoot, "crates/backend/src/server/runtime.rs"),
  "utf8",
);
const browserLauncher = await readFile(
  join(repositoryRoot, "crates/backend/src/server/browser.rs"),
  "utf8",
);
const backendConfig = await readFile(
  join(repositoryRoot, "crates/backend/src/domain/config.rs"),
  "utf8",
);
const capsuleTransport = await readFile(
  join(repositoryRoot, "crates/backend/src/transport/capsule.rs"),
  "utf8",
);
const connectionPolicy = await readFile(
  join(repositoryRoot, "crates/backend/src/transport/connection_policy.rs"),
  "utf8",
);
const typescriptModule = await import(
  pathToFileURL(join(clientRoot, "node_modules/typescript/lib/typescript.js"))
);
const ts = typescriptModule.default ?? typescriptModule;
const fetchPolicyFailures = await inspectFetchCallSites();
const tauriCsp = parseCsp(tauriConfig.app?.security?.csp ?? "");
const runtimeCspLiteral = runtime.match(
  /format!\(\s*"([^"]*connect-src[^"]*)"/su,
)?.[1];
const runtimeCsp = parseCsp(runtimeCspLiteral?.replaceAll("\\\n", " ") ?? "");
const tauriRemoteCommands = ["platform_info", "issue_bootstrap"];
const tauriRemotePermissions = new Set(
  tauriRemoteCommands.map((command) => `allow-${command.replaceAll("_", "-")}`),
);
const tauriAppCommands = [...tauriRemoteCommands, "start_session"];
const tauriAppPermissions = new Set(
  tauriAppCommands.map((command) => `allow-${command.replaceAll("_", "-")}`),
);
const declaredTauriCommands = new Set(
  [
    ...(tauriBuild.match(/\.commands\(&\[([\s\S]*?)\]\)/u)?.[1] ?? "").matchAll(
      /"([a-z_]+)"/gu,
    ),
  ].map((match) => match[1]),
);
const configuredTauriPermissions = new Set(
  tauriCapabilities.flatMap((capability) => capability.permissions ?? []),
);
const remoteTauriCapabilities = tauriCapabilities.filter(
  (capability) => capability.remote,
);
const androidCargoDependencies =
  tauriCargoManifest.match(
    /\[target\.'cfg\(target_os = "android"\)'\.dependencies\]([\s\S]*?)(?=\n\[|$)/u,
  )?.[1] ?? "";

const prohibitedDependency =
  /(?:^|[-_@/])(analytics|appcenter|datadog|firebase|flurry|fullstory|mixpanel|newrelic|opentelemetry|posthog|segment|sentry|telemetry)(?:$|[-_@/])/iu;
const npmDependencies = {
  ...(packageManifest.dependencies ?? {}),
  ...(packageManifest.devDependencies ?? {}),
};
const prohibitedNpm = Object.keys(npmDependencies).filter((name) =>
  prohibitedDependency.test(name),
);
const prohibitedCargo = [...cargoManifest.matchAll(/^([A-Za-z0-9_-]+)\s*=/gmu)]
  .map((match) => match[1])
  .filter((name) => prohibitedDependency.test(name));
const resolvedNpmNames = Object.keys(packageLock.packages ?? {})
  .filter((path) => path.includes("node_modules/"))
  .map((path) => path.slice(path.lastIndexOf("node_modules/") + 13));
const prohibitedResolvedNpm = resolvedNpmNames.filter((name) =>
  prohibitedDependency.test(name),
);
const prohibitedResolvedCargo = [...cargoLock.matchAll(/^name = "([^"]+)"$/gmu)]
  .map((match) => match[1])
  .filter((name) => prohibitedDependency.test(name));

const assertions = [
  [
    tauriLib.includes(".on_permission_request(") &&
      tauriNavigation.includes("PermissionResponse::Deny") &&
      tauriNavigation.includes("PermissionResponse::Default") &&
      tauriNavigation.includes(
        "PermissionKind::Camera | PermissionKind::Microphone | PermissionKind::DisplayCapture",
      ) &&
      sameDirective(tauriCsp.get("frame-src"), ["'none'"]) &&
      sameDirective(runtimeCsp.get("frame-src"), ["'none'"]),
    "WebView capabilities must retain OS consent for capture and deny unrelated access; embedded frames must be blocked",
  ],
  [
    androidActivity.includes("pendingNotificationRequest?.cancelled = true") &&
      androidActivity.includes("pendingDirectoryRequest?.cancelled = true") &&
      androidActivity.includes("permissionRequestCurrent(pending)") &&
      androidActivity.includes("pageOrigin == trustedBackendOrigin") &&
      androidActivity.includes(
        "SystemClock.elapsedRealtime() < pending.expiresAt",
      ) &&
      androidActivity.includes("generation != backgroundGeneration"),
    "deferred permission results require cancellation, expiry and origin checks; superseded background starts must stop polling",
  ],
  [
    /<service[^>]*android:name="\.MessagingService"[^>]*android:exported="false"[^>]*android:foregroundServiceType="specialUse"/su.test(
      androidManifest,
    ) &&
      androidManifest.includes("PROPERTY_SPECIAL_USE_FGS_SUBTYPE") &&
      !androidManifest.includes("BOOT_COMPLETED") &&
      androidMessaging.includes("return START_NOT_STICKY") &&
      androidMessaging.includes("PendingIntent.FLAG_IMMUTABLE") &&
      androidMessaging.includes("val stopped = shutdownBackend()"),
    "background messaging must remain user-started, private, non-sticky, and explicitly stoppable with an immutable notification action",
  ],
  [
    androidActivity.includes(
      "if (!bridgeAlive || webView !== currentWebView || !isMainFrame || message.type != WebMessageCompat.TYPE_STRING) return",
    ) &&
      androidActivity.includes("originFromUri(sourceOrigin) != trusted") &&
      androidActivity.indexOf("val trusted = trustedBackendOrigin") <
        androidActivity.indexOf('"setBackgroundMessaging" ->') &&
      androidActivity.includes(
        '!activityVisible || request.opt("enabled") !is Boolean',
      ) &&
      androidActivity.includes("ActivityResultContracts.RequestPermission()") &&
      androidActivity.includes(
        "notificationPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS)",
      ),
    "background controls require the trusted main-frame backend origin, a visible activity, typed input, and on-demand notification permission",
  ],
  [
    ["anyhow", "secure-comms-backend", "serde", "sha2", "tauri"].every(
      (dependency) =>
        new RegExp(`^${dependency}(?:\\.workspace)?\\s*=`, "mu").test(
          androidCargoDependencies,
        ),
    ),
    "Android Tauri must declare every directly imported Rust dependency in its target-specific manifest section",
  ],
  [prohibitedNpm.length === 0, `prohibited npm dependency: ${prohibitedNpm}`],
  [
    prohibitedResolvedNpm.length === 0,
    `prohibited resolved npm dependency: ${prohibitedResolvedNpm}`,
  ],
  [
    prohibitedCargo.length === 0,
    `prohibited direct Cargo dependency: ${prohibitedCargo}`,
  ],
  [
    prohibitedResolvedCargo.length === 0,
    `prohibited resolved Cargo dependency: ${prohibitedResolvedCargo}`,
  ],
  [
    /iroh\s*=\s*\{[^}]*default-features\s*=\s*false[^}]*\}/su.test(
      cargoManifest,
    ) && !/iroh\s*=\s*\{[^}]*"metrics"[^}]*\}/su.test(cargoManifest),
    "Iroh's optional metrics feature must remain disabled",
  ],
  [
    cargoLock.includes('name = "iroh-relay"') &&
      cargoLock.includes('name = "iroh-metrics"') &&
      capsuleTransport.includes("Endpoint::builder(presets::N0)") &&
      capsuleTransport.includes("builder.clear_ip_transports()") &&
      connectionPolicy.includes("capsule_relay_only: true"),
    "resolved Iroh relay/metrics crates must remain explicitly accounted for by the relay-only capsule policy",
  ],
  [
    fetchPolicyFailures.length === 0,
    `every fetch call must be structurally restricted to a local route: ${fetchPolicyFailures.join(", ")}`,
  ],
  [
    /location\.protocol\s*===\s*["']https:["']\s*\?\s*["']wss:["']\s*:\s*["']ws:["']/u.test(
      clientSync,
    ) &&
      /`\$\{[A-Za-z_$][\w$]*\}\/\/\$\{location\.host\}\/ws\/client`/u.test(
        clientSync,
      ),
    "client WebSocket must remain bound to the current loopback authority",
  ],
  [
    sameDirective(tauriCsp.get("connect-src"), [
      "'self'",
      "http://127.0.0.1:*",
      "ws://127.0.0.1:*",
    ]),
    "Tauri connect-src must contain only self and literal loopback HTTP/WebSocket",
  ],
  [
    sameDirective(runtimeCsp.get("connect-src"), [
      "'self'",
      "ws://{authority}",
    ]),
    "backend connect-src must contain only self and the validated local WebSocket authority",
  ],
  [
    remoteTauriCapabilities.length === 1 &&
      remoteTauriCapabilities.every(
        (capability) =>
          capability.local === false &&
          capability.platforms?.length === 1 &&
          capability.platforms[0] === "android" &&
          capability.windows?.length === 1 &&
          capability.windows[0] === "main" &&
          capability.remote?.urls?.length === 1 &&
          capability.remote.urls[0] === "http://127.0.0.1:*" &&
          sameSet(new Set(capability.permissions), tauriRemotePermissions),
      ),
    "remote Android Tauri IPC must stay limited to the main window, literal embedded-loopback origins, and allowlisted lifecycle commands",
  ],
  [
    tauriCapabilities.every((capability) =>
      capability.permissions?.every((permission) =>
        tauriAppPermissions.has(permission),
      ),
    ),
    "Tauri capabilities must not acquire core or plugin permissions",
  ],
  [
    sameSet(declaredTauriCommands, new Set(tauriAppCommands)) &&
      sameSet(configuredTauriPermissions, tauriAppPermissions) &&
      tauriLib.includes(".plugin(platform::navigation::plugin(") &&
      tauriNavigation.includes("same_origin(url, &backend)"),
    "remote app commands require a generated least-privilege ACL and exact runtime backend-origin navigation guard",
  ],
  [
    clientAppHtml.includes('class="app-loading"') &&
      clientMain.includes("target.replaceChildren()") &&
      clientBootstrap.includes("void start().catch((error) =>") &&
      tauriConfig.app?.windows?.[0]?.backgroundColor === "#081018" &&
      tauriConfig.app?.windows?.[0]?.center === true &&
      tauriConfig.app?.windows?.[0]?.minWidth === 320 &&
      tauriConfig.app?.windows?.[0]?.minHeight === 480,
    "Android and loopback startup must keep visible fallback content and a non-white surface while scripts mount",
  ],
  [
    desktopRunner.includes("desktop-peer-a") &&
      desktopRunner.includes("desktop-peer-b") &&
      desktopRunner.includes('[[ -L "$path"'),
    "two desktop browser processes must keep separate backend sessions and reject linked legacy profiles",
  ],
  [
    desktopWorkflow.includes("run_native_desktop_project()") &&
      unixRunner.includes('run_native_desktop_project 1 "$@"') &&
      unixRunner.includes('run_native_desktop_project 2 "$@"') &&
      desktopRunner.includes(
        "cargo_args=(build --locked -p secure-comms-backend --features desktop-release)",
      ) &&
      desktopRunner.includes("--launch-browser") &&
      !desktopRunner.includes("secure-comms-client"),
    "single and two-instance desktop commands must build the Rust backend and launch the default browser",
  ],
  [
    backendConfig.includes("launch_browser") &&
      runtime.includes("browser::open_browser") &&
      backendConfig.includes("path.is_absolute() && path.is_file()") &&
      backendConfig.includes('extension.eq_ignore_ascii_case("exe")') &&
      /Command::new\(system_launcher\(program\)\?\)\s*\.env_remove\("COMMS_APP_RESTORE_PASSPHRASE"\)\s*\.args\(&arguments\)\s*\.status\(\)/u.test(
        browserLauncher,
      ) &&
      /Command::new\(executable\)\s*\.env_remove\("COMMS_APP_RESTORE_PASSPHRASE"\)\s*\.arg\(url\)\s*\.status\(\)/u.test(
        browserLauncher,
      ) &&
      browserLauncher.includes('root.join("System32").join(program)') &&
      !browserLauncher.includes("sh -c") &&
      !browserLauncher.includes("cmd /c") &&
      browserLauncher.includes("valid_browser_bootstrap_url(url)"),
    "desktop browser launch must be explicit, shell-free, and restricted to the generated loopback bootstrap URL",
  ],
];

const failures = assertions
  .filter(([passed]) => !passed)
  .map(([, message]) => message);
if (failures.length > 0) {
  throw new Error(`Runtime network policy failed:\n- ${failures.join("\n- ")}`);
}

process.stdout.write(
  "Runtime network policy passed: no telemetry SDKs or remote browser egress.\n",
);

function parseCsp(policy) {
  const directives = new Map();
  for (const rawDirective of policy.split(";")) {
    const [name, ...sources] = rawDirective.trim().split(/\s+/u);
    if (!name) continue;
    if (directives.has(name))
      throw new Error(`duplicate CSP directive: ${name}`);
    directives.set(name, sources);
  }
  return directives;
}

function sameDirective(actual, expected) {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    expected.every((source) => actual.includes(source))
  );
}

function sameSet(actual, expected) {
  return (
    actual.size === expected.size &&
    [...expected].every((entry) => actual.has(entry))
  );
}

async function readCapabilities(directory) {
  const names = (await readdir(directory))
    .filter((name) => name.endsWith(".json"))
    .sort();
  return Promise.all(
    names.map(async (name) =>
      JSON.parse(await readFile(join(directory, name), "utf8")),
    ),
  );
}

async function inspectFetchCallSites() {
  const failures = [];
  for (const path of await clientSourceFiles(join(clientRoot, "src"))) {
    let contents = await readFile(path, "utf8");
    if (extname(path) === ".svelte") {
      contents = [
        ...contents.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gu),
      ]
        .map((match) => match[1])
        .join("\n");
    }
    const repositoryPath = relative(clientRoot, path).split(sep).join("/");
    const source = ts.createSourceFile(
      repositoryPath,
      contents,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "fetch"
      ) {
        const firstArgument = node.arguments[0];
        if (repositoryPath === "src/lib/authBootstrap.ts") {
          if (
            !firstArgument ||
            !ts.isStringLiteral(firstArgument) ||
            firstArgument.text !== "/auth/exchange"
          ) {
            failures.push(
              `${repositoryPath}:${source.getLineAndCharacterOfPosition(node.pos).line + 1}`,
            );
          }
        } else if (repositoryPath === "src/lib/api.ts") {
          const owner = enclosingFunction(node);
          const allowedOwners = new Set(["request", "fetchLocalFile"]);
          if (
            !owner ||
            !allowedOwners.has(owner.name?.text ?? "") ||
            !firstArgument ||
            !ts.isIdentifier(firstArgument) ||
            firstArgument.text !== "path" ||
            !hasEarlierLocalPathGuard(owner, node, "path")
          ) {
            failures.push(
              `${repositoryPath}:${source.getLineAndCharacterOfPosition(node.pos).line + 1}`,
            );
          }
        } else {
          failures.push(
            `${repositoryPath}:${source.getLineAndCharacterOfPosition(node.pos).line + 1}`,
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return failures;
}

function enclosingFunction(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return parent;
  }
  return null;
}

function hasEarlierLocalPathGuard(owner, fetchCall, argumentName) {
  let found = false;
  const visit = (node) => {
    if (node.pos >= fetchCall.pos) return;
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "isLocalApiPath" &&
      node.arguments.length === 1 &&
      ts.isIdentifier(node.arguments[0]) &&
      node.arguments[0].text === argumentName
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(owner.body);
  return found;
}

async function clientSourceFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await clientSourceFiles(path)));
    else if ([".ts", ".svelte"].includes(extname(entry.name))) files.push(path);
  }
  return files;
}
