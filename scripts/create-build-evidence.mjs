import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  readFile,
  readdir,
  readlink,
  writeFile,
} from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const { stdout } = await execFileAsync("git", ["ls-files", "-z"], {
  cwd: repositoryRoot,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
});
const sourcePaths = stdout.split("\0").filter(Boolean).sort();
const cargoTarget = resolve(
  repositoryRoot,
  process.env.COMMS_APP_CARGO_TARGET_DIR ||
    join(process.env.COMMS_APP_CACHE_ROOT || ".cache", "target"),
);
const desktopExecutables = await existingRegularFiles([
  join(cargoTarget, "release/secure-comms-backend"),
  join(cargoTarget, "release/secure-comms-backend.exe"),
]);
const webAssets = await filesBelow(join(repositoryRoot, "apps/client/dist"));
const androidPackages = (
  await filesBelow(
    join(repositoryRoot, "apps/client/src-tauri/gen/android/app/build/outputs"),
  )
).filter((path) => /\.(?:aab|apk)$/u.test(path));
const distributionPaths = [
  ...desktopExecutables,
  ...webAssets,
  ...androidPackages,
];

if (sourcePaths.length === 0) throw new Error("no tracked source files found");
if (desktopExecutables.length === 0 && androidPackages.length === 0) {
  throw new Error("no release desktop executable or Android package found");
}
if (desktopExecutables.length > 0 && webAssets.length === 0) {
  throw new Error("desktop release evidence requires the built web interface");
}

await writeManifest("source.sha256", sourcePaths);
await writeManifest(
  "bundle.sha256",
  distributionPaths.sort().map((path) => relative(repositoryRoot, path)),
);
process.stdout.write(
  `Recorded ${sourcePaths.length} source files and ${distributionPaths.length} distribution files.\n`,
);

async function writeManifest(name, repositoryPaths) {
  const lines = [];
  for (const repositoryPath of repositoryPaths) {
    if (/[\0\r\n]/u.test(repositoryPath)) {
      throw new Error(
        `manifest path contains a control separator: ${repositoryPath}`,
      );
    }
    const path = join(repositoryRoot, repositoryPath);
    const metadata = await lstat(path);
    let contents;
    if (metadata.isSymbolicLink()) {
      contents = Buffer.from(`symlink:${await readlink(path)}`, "utf8");
    } else if (metadata.isFile()) {
      contents = await readFile(path);
    } else {
      throw new Error(`manifest source is not a file: ${repositoryPath}`);
    }
    const digest = createHash("sha256").update(contents).digest("hex");
    lines.push(`${digest}  ${repositoryPath.split(sep).join("/")}`);
  }
  await writeFile(join(repositoryRoot, name), `${lines.join("\n")}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
}

async function filesBelow(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`packaged bundle contains a symbolic link: ${path}`);
    }
    if (entry.isDirectory()) files.push(...(await filesBelow(path)));
    if (entry.isFile()) files.push(path);
  }
  return files;
}

async function existingRegularFiles(paths) {
  const files = [];
  for (const path of paths) {
    try {
      const metadata = await lstat(path);
      if (metadata.isSymbolicLink() || !metadata.isFile()) {
        throw new Error(`release executable is linked or not a file: ${path}`);
      }
      files.push(path);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return files;
}
