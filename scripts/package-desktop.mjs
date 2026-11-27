import { execFileSync } from "node:child_process";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = resolve(root, process.env.CARGO_TARGET_DIR || "target");
const output = resolve(root, process.argv[2] || ".cache/release");
const { version } = JSON.parse(
  await readFile(join(root, "apps/client/package.json"), "utf8"),
);
const platform = { win32: "windows", linux: "linux", darwin: "macos" }[
  process.platform
];
if (!platform || !["x64", "arm64"].includes(process.arch)) {
  throw new Error("Unsupported desktop release platform");
}
const windows = platform === "windows";
const name = `secure-comms-${version}-${platform}-${process.arch}`;
const archive = `${name}.${windows ? "zip" : "tar.gz"}`;
const executable = windows ? "Secure Comms.exe" : "secure-comms";
const builtExecutable = join(
  target,
  "release",
  `secure-comms-backend${windows ? ".exe" : ""}`,
);

if (process.env.GITHUB_ACTIONS === "true") {
  const binary = await readFile(builtExecutable);
  const buildRoots = [
    resolve(root),
    resolve(process.env.CARGO_HOME || join(homedir(), ".cargo")),
  ];
  for (const path of buildRoots) {
    const forward = path.replaceAll("\\", "/");
    if (
      binary.includes(`${forward}/`) ||
      (windows && binary.includes(`${forward.replaceAll("/", "\\")}\\`))
    ) {
      throw new Error("Release executable contains an absolute build path");
    }
  }
}

await mkdir(output, { recursive: true });
const staging = await mkdtemp(join(output, "stage-"));
try {
  const packageRoot = join(staging, name);
  await mkdir(packageRoot);
  await copyFile(builtExecutable, join(packageRoot, executable));
  await cp(join(root, "apps/client/dist"), join(packageRoot, "web"), {
    recursive: true,
  });
  await copyFile(join(root, "LICENSE"), join(packageRoot, "LICENSE"));
  await copyFile(
    join(root, "docs/INSTALL.txt"),
    join(packageRoot, "INSTALL.txt"),
  );
  const actualVersion = execFileSync(
    join(packageRoot, executable),
    ["--version"],
    {
      cwd: staging,
      encoding: "utf8",
    },
  ).trim();
  if (actualVersion !== `Secure Comms ${version}`) {
    throw new Error(`Built executable version differs from ${version}`);
  }
  execFileSync(join(packageRoot, executable), ["--check-bundle"], {
    cwd: staging,
    stdio: "inherit",
  });
  for (const asset of ["app.html", "index.html", "THIRD_PARTY_LICENSES.txt"]) {
    await readFile(join(packageRoot, "web", asset));
  }
  execFileSync(
    "tar",
    [windows ? "-acf" : "-czf", join(staging, archive), "-C", staging, name],
    { stdio: "inherit" },
  );
  await rename(join(staging, archive), join(output, archive));
  console.log(join(output, archive));
} finally {
  await rm(staging, { recursive: true, force: true });
}
