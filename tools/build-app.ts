/**
 * Build a self-contained, locally signed Quorum.app.
 *
 *   node --import tsx tools/build-app.ts [--automation] [--install]
 *
 * --install replaces ~/Applications/Quorum.app, and refuses while it is running.
 *
 * Nothing is downloaded. The Node runtime must already be at the pinned path in
 * pin-manifest.json, and packages come from the locked install.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { builtinModules } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { installApp, requireNotRunning } from "./install-app.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const automation = process.argv.includes("--automation");
const install = process.argv.includes("--install");
const pins = JSON.parse(readFileSync(join(root, "pin-manifest.json"), "utf8"));
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? "0.1.0";
const workspaces = ["contracts", "kernel", "security", "adapters", "service", "migration"];

const run = (command: string, args: string[], cwd = root) =>
  execFileSync(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const step = (message: string) => process.stdout.write(`• ${message}\n`);

const target = join(homedir(), "Applications", "Quorum.app");
// Said before the build, which would be wasted.
if (install) requireNotRunning(target);

/** Which source this copy came from, so an installed one can be told apart. */
function sourceCommit() {
  try {
    const commit = run("/usr/bin/git", ["rev-parse", "--short=10", "HEAD"]).trim();
    const changed = run("/usr/bin/git", ["status", "--porcelain", "--", "packages", "desktop", "tools", "package-lock.json", "pin-manifest.json"]).trim();
    return { commit: commit + (changed ? "+changes" : ""), number: run("/usr/bin/git", ["rev-list", "--count", "HEAD"]).trim() };
  } catch {
    return { commit: "unknown", number: "0" };
  }
}
const built = sourceCommit();

const node = join(root, pins.desktopNode.path);
if (!existsSync(node) || sha256(node) !== pins.desktopNode.sha256) {
  throw new Error(`The pinned Node runtime is missing or changed: ${pins.desktopNode.path}`);
}

const output = join(root, "dist", ...(automation ? ["test"] : []), "Quorum.app");
mkdirSync(dirname(output), { recursive: true });
const staging = mkdtempSync(join(dirname(output), ".build-"));
const bundle = join(staging, "Quorum.app");
const contents = join(bundle, "Contents");
const resources = join(contents, "Resources");
const app = join(resources, "app");
for (const dir of [join(contents, "MacOS"), join(resources, "runtime"), app]) mkdirSync(dir, { recursive: true });

step("Building the interface");
run(process.execPath, [join(root, "node_modules/vite/bin/vite.js"), "build"], join(root, "packages/ui"));

step("Compiling the service");
run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.desktop.json", "--outDir", app]);
copyFileSync(join(root, "pin-manifest.json"), join(app, "pin-manifest.json"));
writeFileSync(join(app, "package.json"), JSON.stringify({ private: true, type: "module" }) + "\n");
const toJs = (value: unknown): unknown =>
  typeof value === "string"
    ? value.replace(/\.ts$/, ".js")
    : Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, toJs(v)]));
for (const name of workspaces) {
  const source = JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8"));
  writeFileSync(
    join(app, "packages", name, "package.json"),
    JSON.stringify({ name: source.name, version: source.version, private: true, type: "module", exports: toJs(source.exports) }, null, 2) + "\n"
  );
}
mkdirSync(join(app, "node_modules/@collab"), { recursive: true });
for (const name of workspaces) {
  symlinkSync(`../../packages/${name}`, join(app, "node_modules/@collab", name));
}
cpSync(join(root, "packages/ui/dist"), join(app, "packages/ui/dist"), {
  recursive: true,
  filter: (path) => !path.endsWith(".map")
});

step("Copying locked dependencies");
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")).packages as Record<string, any>;
/** Resolve a dependency the way Node does, walking up from the requiring package. */
function locate(from: string, name: string): string | null {
  for (let base = from; ; ) {
    const key = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
    if (lock[key]) return key;
    if (!base) return null;
    const cut = base.lastIndexOf("/node_modules/");
    base = cut >= 0 ? base.slice(0, cut) : "";
  }
}
// The Agent SDK's entry file is one self-contained bundle. Its peer packages
// (about 25 MB) serve its type declarations and other entry points, so they are
// not shipped. That is checked here, and the built service is loaded below.
const agentSdk = "@anthropic-ai/claude-agent-sdk";
const sdkImports = ts.preProcessFile(readFileSync(join(root, "node_modules", agentSdk, "sdk.mjs"), "utf8"), true, true).importedFiles;
const needed = sdkImports.map((file) => file.fileName).filter((name) => !builtinModules.includes(name.replace(/^node:/, "")));
if (needed.length) throw new Error(`The Agent SDK now needs ${[...new Set(needed)].join(", ")}; ship its peer packages`);
const closure = new Set<string>();
const queue: Array<[string, string]> = workspaces.flatMap((name) =>
  Object.keys(lock[`packages/${name}`]?.dependencies ?? {})
    .filter((dependency) => !dependency.startsWith("@collab/"))
    .map((dependency): [string, string] => [`packages/${name}`, dependency])
);
const forThisMac = (entry: any) =>
  (!entry.os || entry.os.includes("darwin")) && (!entry.cpu || entry.cpu.includes("arm64"));
while (queue.length) {
  const [from, name] = queue.shift()!;
  const key = locate(from, name);
  const owner = lock[from];
  const optional = Boolean(owner?.optionalDependencies?.[name] || owner?.peerDependenciesMeta?.[name]?.optional);
  if (!key || !forThisMac(lock[key]) || !existsSync(join(root, key))) {
    if (optional) continue;
    throw new Error(`Locked dependency is not installed: ${name} (needed by ${from})`);
  }
  if (closure.has(key)) continue;
  closure.add(key);
  const entry = lock[key];
  const peers = key.endsWith(`node_modules/${agentSdk}`) ? {} : entry.peerDependencies;
  for (const next of Object.keys({ ...entry.dependencies, ...peers, ...entry.optionalDependencies })) {
    queue.push([key, next]);
  }
}
for (const key of [...closure].sort()) {
  const source = join(root, key);
  const installed = JSON.parse(readFileSync(join(source, "package.json"), "utf8")).version;
  if (installed !== lock[key].version) throw new Error(`Installed ${key} ${installed} differs from the lock`);
  cpSync(source, join(app, key), {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    filter: (path) => basename(path) !== "node_modules" || path === source
  });
}

step("Adding the Node runtime");
copyFileSync(node, join(resources, "runtime/node"), constants.COPYFILE_FICLONE);
// Fails the build if anything the service imports was left out.
run(join(resources, "runtime/node"), ["--input-type=module", "-e", 'await import("./packages/service/src/server.js")'], app);
const licence = join(dirname(dirname(node)), "LICENSE");
if (existsSync(licence)) copyFileSync(licence, join(resources, "runtime/NODE-LICENSE"));

step("Drawing the icon");
const iconset = join(staging, "AppIcon.iconset");
run("/usr/bin/xcrun", ["swift", join(root, "desktop/Icon.swift"), iconset]);
run("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", join(resources, "AppIcon.icns")]);

step("Compiling the Mac app");
const sources = readdirSync(join(root, "desktop/Sources"))
  .filter((name) => name.endsWith(".swift"))
  .map((name) => join(root, "desktop/Sources", name));
run("/usr/bin/xcrun", [
  "swiftc",
  "-O",
  "-target",
  "arm64-apple-macos14.0",
  "-module-name",
  "Quorum",
  ...(automation ? ["-D", "AUTOMATION"] : []),
  ...sources,
  "-o",
  join(contents, "MacOS/Quorum")
]);

const identifier = automation ? "local.quorum.desktop.test" : "local.quorum.desktop";
const plist = (entries: Record<string, string>) =>
  Object.entries(entries).map(([k, v]) => `  <key>${k}</key>\n  ${v}`).join("\n");
const text = (value: string) => `<string>${value}</string>`;
writeFileSync(
  join(contents, "Info.plist"),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${plist({
  CFBundleIdentifier: text(identifier),
  CFBundleName: text("Quorum"),
  CFBundleDisplayName: text("Quorum"),
  CFBundleExecutable: text("Quorum"),
  CFBundlePackageType: text("APPL"),
  CFBundleIconFile: text("AppIcon"),
  CFBundleShortVersionString: text(version),
  // macOS wants a number here. The About panel shows the commit.
  CFBundleVersion: text(built.number),
  QuorumCommit: text(built.commit),
  CFBundleInfoDictionaryVersion: text("6.0"),
  LSMinimumSystemVersion: text("14.0"),
  LSApplicationCategoryType: text("public.app-category.productivity"),
  LSMultipleInstancesProhibited: "<true/>",
  NSHighResolutionCapable: "<true/>",
  NSPrincipalClass: text("NSApplication"),
  NSAppTransportSecurity: "<dict><key>NSAllowsLocalNetworking</key><true/></dict>"
})}
</dict>
</plist>
`
);

step("Signing");
run("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", identifier, "--timestamp=none", bundle]);

step("Auditing signatures, links and libraries");
audit(bundle);

rmSync(output, { recursive: true, force: true });
renameSync(bundle, output);
rmSync(staging, { recursive: true, force: true });
step(`Built ${relative(root, output)} from ${built.commit}`);
if (install) {
  installApp(output, target);
  step(`Installed ${target}`);
  // Copy the person's pinned Gemini runtime beside the app's own files, so the
  // installed app does not depend on this checkout staying where it is.
  const gemini = join(root, "artifacts/runtime/antigravity/1.6.4/agy");
  const kept = join(homedir(), "Library/Application Support/Quorum/runtime/antigravity/agy");
  if (existsSync(gemini)) {
    mkdirSync(dirname(kept), { recursive: true, mode: 0o700 });
    copyFileSync(gemini, kept, constants.COPYFILE_FICLONE);
    step(`Copied the Gemini runtime to ${kept}`);
  }
}

function audit(directory: string) {
  const inside = realpathSync(directory) + sep;
  const machO: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) {
        if (readlinkSync(path).startsWith("/") || !realpathSync(path).startsWith(inside)) {
          throw new Error(`Link leaves the bundle: ${relative(directory, path)}`);
        }
      } else if (info.isDirectory()) walk(path);
      else if (info.size >= 4 && isMachO(path)) machO.push(path);
    }
  };
  walk(directory);
  for (const path of machO) {
    run("/usr/bin/codesign", ["--verify", "--strict", path]);
    const libraries = run("/usr/bin/otool", ["-L", path])
      .split("\n")
      .filter((line) => line.startsWith("\t"))
      .map((line) => line.trim().split(" (")[0]!);
    const foreign = libraries.filter((l) => !/^(\/usr\/lib\/|\/System\/Library\/)/.test(l));
    if (foreign.length) throw new Error(`${relative(directory, path)} needs ${foreign.join(", ")}`);
    process.stdout.write(`    ${relative(directory, path)} signed, ${libraries.length} system libraries\n`);
  }
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", directory]);
}

function isMachO(path: string) {
  const head = Buffer.alloc(4);
  const fd = openSync(path, "r");
  try {
    readSync(fd, head, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  return ["cffaedfe", "cafebabe", "feedfacf"].includes(head.toString("hex"));
}
