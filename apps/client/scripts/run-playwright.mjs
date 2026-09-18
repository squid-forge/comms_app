import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const clientRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(clientRoot, "..", "..");
const localLinuxLibraries = [
  resolve(repositoryRoot, ".cache", "chromium-host-libs"),
  resolve(repositoryRoot, ".cache", "playwright-libs", "usr", "lib"),
];
const playwrightCli = resolve(
  clientRoot,
  "node_modules",
  "@playwright",
  "test",
  "cli.js",
);

if (!existsSync(playwrightCli)) {
  console.error("Playwright is not installed. Run `npm ci` first.");
  process.exit(1);
}

const args = process.argv.slice(2);
const environment = {
  ...process.env,
  PLAYWRIGHT_BROWSERS_PATH: resolve(repositoryRoot, ".cache", "playwright"),
};
if (process.platform === "linux") {
  const availableLibraries = localLinuxLibraries.filter((path) =>
    existsSync(path),
  );
  if (availableLibraries.length > 0) {
    environment.LD_LIBRARY_PATH = [
      ...availableLibraries,
      process.env.LD_LIBRARY_PATH,
    ]
      .filter(Boolean)
      .join(delimiter);
  }
  const localLinuxRoot = resolve(repositoryRoot, ".cache", "playwright-libs");
  if (existsSync(resolve(localLinuxRoot, "etc", "fonts"))) {
    environment.FONTCONFIG_FILE = resolve(
      localLinuxRoot,
      "etc",
      "fonts",
      "fonts.conf",
    );
    environment.FONTCONFIG_PATH = resolve(localLinuxRoot, "etc", "fonts");
    environment.FONTCONFIG_SYSROOT = localLinuxRoot;
  }
  environment.XDG_CACHE_HOME = resolve(repositoryRoot, ".cache");
}

const result = spawnSync(process.execPath, [playwrightCli, ...args], {
  cwd: clientRoot,
  env: environment,
  stdio: "inherit",
});

if (result.error) {
  console.error(`Unable to start Playwright: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
