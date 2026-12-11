#!/usr/bin/env node
/** Prepare one complete native payload from reviewed source and digest pins. */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative as relativePath, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson, command, jsonFile, requireCondition } from "./common.ts";
import { digestFile } from "./release.ts";
import { REQUIRED, sha, snapshot } from "./source-provenance.ts";

const UPSTREAM = new Set(["spaced", "space-cli", "subs", "subs-prover", "certrelay"]);
const PATCHES = ["subs-u1b-attach-commit-txid.patch", "subs-fabric-seed.patch", "subs-loopback.patch"] as const;

const LOCKS: Record<string, string> = {
  spaces: "5fce772195dabf62ccbec43e873ed0ecbd249bcc958630775393ce69fb8c29c1",
  subs: "ed20b7420f32c7f55f0a5c8853516b38c03af2a8c20aed91643c354668720434",
  certrelay: "68e032f219a2fb43fa1e32d671277ef432633489f031d960bb68e7389b40ae77",
};

const VERIFIER_INPUTS = new Set([
  "regtest/verifier/Cargo.toml",
  "regtest/verifier/Cargo.lock",
  "regtest/verifier/src/main.rs",
  "regtest/verifier/src/lib.rs",
]);

function isInside(child: string, parent: string): boolean {
  const rel = relativePath(parent, child);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function publicManifest(source: string, destination: string, maximum = 65536): Record<string, any> {
  jsonFile(source, maximum);
  mkdirSync(dirname(destination), { recursive: true, mode: 0o755 });
  if (existsSync(destination)) {
    requireCondition(digestFile(destination) === digestFile(source), "native-build-manifest-mismatch");
  } else {
    copyFileSync(source, destination);
    chmodSync(destination, 0o644);
  }
  return jsonFile(destination, maximum);
}

function upstream(
  repository: string,
  built: Record<string, any>,
  name: string,
  record: Record<string, any>,
  source: string,
): Record<string, any> {
  const componentMap: Record<string, string> = {
    spaced: "spaces",
    "space-cli": "spaces",
    subs: "subs",
    "subs-prover": "subs",
    certrelay: "certrelay",
  };
  const component = componentMap[name]!;
  const pins: Record<string, string> = {};
  for (const line of readFileSync(join(repository, "regtest/pins.env"), "utf8").split(/\r?\n/)) {
    if (line.startsWith("SPACES_COMMIT=") || line.startsWith("SUBS_COMMIT=") || line.startsWith("CERTRELAY_COMMIT=")) {
      const idx = line.indexOf("=");
      pins[line.slice(0, idx)] = line.slice(idx + 1);
    }
  }
  const pinKey = { spaces: "SPACES_COMMIT", subs: "SUBS_COMMIT", certrelay: "CERTRELAY_COMMIT" }[component]!;
  const expected = pins[pinKey];
  const rows = Array.isArray(built.sources) ? built.sources.filter((r: any) => r?.name === component) : [];
  const row = built.artifacts?.[name] ?? {};
  const argsMap: Record<string, string[]> = {
    spaces: ["-p", "spaces_client", "--bin", "spaced", "--bin", "space-cli"],
    subs: ["-p", "subs", "--bin", "subs"],
    "subs-prover": ["-p", "subs-prover", "--bin", "subs-prover"],
    certrelay: ["-p", "relay", "--bin", "certrelay"],
  };
  const expectedArgs = argsMap[name === "subs-prover" ? "subs-prover" : component]!;
  const expectedCommand = ["cargo", "+1.94.1", "build", "--release", "--locked", "--offline", ...expectedArgs];
  const artifactKeys = built.artifacts && typeof built.artifacts === "object" ? Object.keys(built.artifacts) : [];
  requireCondition(
    built.version === 1 &&
      built.complete === true &&
      artifactKeys.length === UPSTREAM.size &&
      [...UPSTREAM].every(k => Object.hasOwn(built.artifacts, k)) &&
      rows.length === 1 &&
      rows[0].commit === expected &&
      row.component === component &&
      row.sourceCommit === expected &&
      rows[0].cargoLockSha256 === LOCKS[component] &&
      row.cargoLockSha256 === LOCKS[component] &&
      row.version === record.version &&
      row.sha256 === record.sha256 &&
      row.bytes === statSync(source).size &&
      row.operatorPrivatePathPrefixesPresent === false &&
      Array.isArray(row.effectivePackageFeatures) &&
      row.effectivePackageFeatures.every((f: unknown) => f === "default") &&
      Array.isArray(row.command) &&
      row.command.length === expectedCommand.length &&
      row.command.every((c: unknown, i: number) => c === expectedCommand[i]),
    "unqualified-upstream-artifact",
  );
  const policy = built.buildPolicy ?? {};
  requireCondition(
    policy.toolchain === "1.94.1" &&
      policy.target === "x86_64-unknown-linux-gnu" &&
      policy.gpuFeatures === false &&
      policy.testRigFeature === false &&
      policy.publishedGuestProgramsRebuilt === false,
    "unsupported-upstream-build-profile",
  );
  const patches: Record<string, string> = {};
  for (const patch of PATCHES) {
    patches[patch] = digestFile(join(repository, "regtest/upstream", patch));
  }
  requireCondition(
    canonicalJson(row.appliedPatches) === canonicalJson(component === "subs" ? patches : {}) &&
      (component !== "subs" || canonicalJson(built.patches) === canonicalJson(patches)),
    "required-subs-capabilities-not-pinned",
  );
  return row;
}

function copyFilteredTree(
  sourceDir: string,
  destDir: string,
  ignore?: (name: string) => boolean,
): void {
  mkdirSync(destDir, { recursive: true, mode: 0o755 });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (ignore?.(entry.name)) continue;
    const from = join(sourceDir, entry.name);
    const to = join(destDir, entry.name);
    const info = lstatSync(from);
    if (info.isDirectory() && !info.isSymbolicLink()) {
      copyFilteredTree(from, to, ignore);
    } else if (info.isFile() && !info.isSymbolicLink()) {
      copyFileSync(from, to);
      chmodSync(to, (info.mode & 0o111) !== 0 ? 0o755 : 0o644);
    }
  }
}

export function assemble(
  repositoryInput: string,
  nativeProfilePath: string,
  destinationInput: string,
  packagingSourceInput: string,
): { sourceCommit: string; artifacts: Record<string, string> } {
  const repository = realpathSync(resolve(repositoryInput));
  const destination = resolve(destinationInput);
  const packagingSource = realpathSync(resolve(packagingSourceInput));
  requireCondition(packagingSource === join(repository, "deploy"), "canonical-packaging-source-required");
  const before = snapshot(repository);
  requireCondition(!existsSync(destination) && !isInside(destination, repository), "payload-path-overlap");

  const profile = jsonFile(nativeProfilePath);
  requireCondition(
    profile &&
      typeof profile === "object" &&
      Object.keys(profile).sort().join(",") === "artifacts,version" &&
      profile.version === 1 &&
      profile.artifacts &&
      typeof profile.artifacts === "object" &&
      Object.keys(profile.artifacts).length === REQUIRED.size &&
      [...REQUIRED].every(k => Object.hasOwn(profile.artifacts, k)),
    "complete-native-profile-required",
  );

  mkdirSync(join(destination, "bin"), { recursive: true, mode: 0o755 });
  const native: Record<string, Record<string, any>> = {};

  for (const [name, record] of Object.entries<Record<string, any>>(profile.artifacts)) {
    const needsManifest = UPSTREAM.has(name) || name === "subspace-export" || name === "subspace-verifier";
    const expectedKeys = needsManifest ? "artifactManifest,sha256,source,version" : "sha256,source,version";
    requireCondition(
      record &&
        typeof record === "object" &&
        Object.keys(record).sort().join(",") === expectedKeys &&
        typeof record.version === "string" &&
        record.version.length > 0,
      "invalid-native-profile",
    );
    const source = String(record.source);
    const sInfo = lstatSync(source, { throwIfNoEntry: false });
    requireCondition(
      sInfo !== undefined && sInfo.isFile() && !sInfo.isSymbolicLink() && sInfo.size > 0 && digestFile(source) === record.sha256,
      "native-artifact-digest-mismatch",
    );
    const destBin = join(destination, "bin", name);
    copyFileSync(source, destBin);
    chmodSync(destBin, 0o755);
    requireCondition(digestFile(destBin) === record.sha256, "copied-native-artifact-digest-mismatch");
    native[name] = { path: `bin/${name}`, sha256: record.sha256, version: record.version };

    if (UPSTREAM.has(name)) {
      const manifestPath = join(destination, "share/native/upstream-build.manifest.json");
      const built = publicManifest(String(record.artifactManifest), manifestPath, 1024 * 1024);
      const row = upstream(repository, built, name, record, source);
      const rowPath = String(row.path);
      requireCondition(
        !isAbsolute(rowPath) &&
          !rowPath.split("/").includes("..") &&
          realpathSync(join(dirname(String(record.artifactManifest)), rowPath)) === realpathSync(source),
        "upstream-artifact-path-mismatch",
      );
      native[name]!.artifactManifest = relativePath(destination, manifestPath).split("\\").join(posix.sep);
    }

    if (name === "subspace-verifier") {
      const manifestPath = join(destination, "share/native/subspace-verifier.manifest.json");
      const verified = publicManifest(String(record.artifactManifest), manifestPath);
      const vInputs = verified.inputs && typeof verified.inputs === "object" ? verified.inputs : {};
      requireCondition(
        verified.binarySha256 === record.sha256 &&
          verified.library === "libveritas-0.4.4" &&
          verified.spacesNums === "0.4.2" &&
          verified.remappedBuildPaths === true &&
          verified.target === "x86_64-unknown-linux-gnu" &&
          Object.keys(vInputs).length === VERIFIER_INPUTS.size &&
          [...VERIFIER_INPUTS].every(k => Object.hasOwn(vInputs, k) && digestFile(join(repository, k)) === vInputs[k]),
        "verifier-source-profile-mismatch",
      );
      native[name]!.artifactManifest = relativePath(destination, manifestPath).split("\\").join(posix.sep);
    }

    if (name === "subspace-export") {
      const manifestPath = join(destination, "share/native/subspace-export.manifest.json");
      const exported = publicManifest(String(record.artifactManifest), manifestPath);
      requireCondition(
        exported.binarySha256 === record.sha256 &&
          exported.remappedBuildPaths === true &&
          exported.library === "libveritas-0.4.4" &&
          exported.spacesNums === "0.4.2" &&
          exported.target === "x86_64-unknown-linux-gnu" &&
          Array.isArray(exported.profiles) &&
          exported.profiles.length === 2 &&
          exported.profiles[0] === "spacecert-v1" &&
          exported.profiles[1] === "spacemsg-0.4.4",
        "export-artifact-profile-mismatch",
      );
      const inputs: Record<string, string> = {
        "native/export/Cargo.toml": "cargoTomlSha256",
        "native/export/Cargo.lock": "lockSha256",
        "native/export/src/main.rs": "sourceSha256",
      };
      requireCondition(
        Object.entries(inputs).every(([p, field]) => digestFile(join(repository, p)) === exported[field]),
        "export-source-profile-mismatch",
      );
      const sourceInputs: Record<string, string> = {};
      for (const p of [...Object.keys(inputs), "ts/tools/build-native-export.ts", "native/export/rust-toolchain.toml"]) {
        sourceInputs[p] = digestFile(join(repository, p));
      }
      native[name]!.sourceInputs = sourceInputs;
      native[name]!.artifactManifest = relativePath(destination, manifestPath).split("\\").join(posix.sep);
    }
  }

  requireCondition(
    native.node?.version === "24.14.0" &&
      native.bitcoind?.version === "31.2" &&
      native["bitcoin-cli"]?.version === "31.2",
    "unsupported-native-version",
  );

  const appTs = join(destination, "app/ts");
  mkdirSync(appTs, { recursive: true, mode: 0o755 });
  copyFilteredTree(join(repository, "ts/src"), join(appTs, "src"));
  for (const name of ["package.json", "package-lock.json"]) {
    copyFileSync(join(repository, "ts", name), join(appTs, name));
    chmodSync(join(appTs, name), 0o644);
  }
  const npmBin = existsSync(join(dirname(process.execPath), "npm"))
    ? join(dirname(process.execPath), "npm")
    : "npm";
  command([npmBin, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: appTs,
    timeout: 300,
  });

  for (const name of ["native", "client", "recovery"] as const) {
    copyFilteredTree(
      join(packagingSource, name),
      join(destination, name),
      entryName =>
        entryName.startsWith("test") ||
        entryName === "__pycache__" ||
        entryName.endsWith(".pyc") ||
        entryName.endsWith(".py"),
    );
  }

  const nativeArtifactsPath = join(destination, "native-artifacts.json");
  writeFileSync(
    nativeArtifactsPath,
    canonicalJson({
      version: 1,
      requires: {
        platform: "linux-x86_64",
        systemd: 255,
        opensslMajor: 3,
      },
      artifacts: native,
    }) + "\n",
    { mode: 0o644 },
  );
  chmodSync(nativeArtifactsPath, 0o644);

  requireCondition(canonicalJson(snapshot(repository)) === canonicalJson(before), "source-changed-during-assembly");
  requireCondition(
    Object.entries(before.payloadInputs).every(([p, d]) => sha(join(destination, p)) === d),
    "copied-source-input-differs",
  );

  const provenancePath = join(destination, "source-provenance.json");
  writeFileSync(provenancePath, canonicalJson(before) + "\n", { mode: 0o644 });
  chmodSync(provenancePath, 0o644);

  const artifactsOut: Record<string, string> = {};
  for (const [name, rec] of Object.entries(native)) {
    artifactsOut[name] = String(rec.sha256);
  }
  return { sourceCommit: before.sourceCommit, artifacts: artifactsOut };
}

function main(): void {
  const argv = process.argv.slice(2);
  try {
    let repository: string | undefined;
    let nativeProfile: string | undefined;
    let destination: string | undefined;
    let packagingSource: string | undefined;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--repository" && argv[i + 1]) repository = argv[++i];
      else if (argv[i] === "--native-profile" && argv[i + 1]) nativeProfile = argv[++i];
      else if (argv[i] === "--destination" && argv[i + 1]) destination = argv[++i];
      else if (argv[i] === "--packaging-source" && argv[i + 1]) packagingSource = argv[++i];
      else throw Error("invalid arguments");
    }
    requireCondition(Boolean(repository && nativeProfile && destination && packagingSource));
    const result = assemble(repository!, nativeProfile!, destination!, packagingSource!);
    process.stdout.write(JSON.stringify({ ok: true, ...result }) + "\n");
  } catch {
    process.stdout.write(JSON.stringify({ ok: FalseJson, code: "complete-native-payload-unavailable" }) + "\n");
    process.exitCode = 2;
  }
}

const FalseJson = false;

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main();
}
