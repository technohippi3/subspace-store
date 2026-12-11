/** Bind native assembly's copied source inputs to one clean Git commit. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, posix, relative as relativePath, resolve } from "node:path";
import { command, jsonFile, requireCondition } from "./common.ts";

export const REQUIRED = new Set([
  "node",
  "bitcoind",
  "bitcoin-cli",
  "spaced",
  "space-cli",
  "subs",
  "subs-prover",
  "certrelay",
  "subspace-verifier",
  "subspace-export",
]);

export const EXTRA_INPUTS = new Set([
  "regtest/pins.env",
  "regtest/verifier/Cargo.toml",
  "regtest/verifier/Cargo.lock",
  "regtest/verifier/src/main.rs",
  "regtest/verifier/src/lib.rs",
  "native/export/Cargo.toml",
  "native/export/Cargo.lock",
  "native/export/src/main.rs",
  "native/export/rust-toolchain.toml",
  "ts/tools/build-native-export.ts",
  "regtest/upstream/subs-u1b-attach-commit-txid.patch",
  "regtest/upstream/subs-fabric-seed.patch",
  "regtest/upstream/subs-loopback.patch",
]);

export function copiedPath(rel: string): string | null {
  const parts = rel.split("/");
  if (rel === "ts/package.json" || rel === "ts/package-lock.json" || (parts[0] === "ts" && parts[1] === "src")) {
    return `app/${rel}`;
  }
  if (parts.length >= 2 && parts[0] === "deploy" && ["native", "client", "recovery"].includes(parts[1]!)) {
    const tail = parts.slice(2);
    if (tail.some(p => p.startsWith("test") || p === "__pycache__" || p.endsWith(".pyc") || p.endsWith(".py"))) {
      return null;
    }
    return parts.slice(1).join("/");
  }
  return null;
}

export function sha(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function isInside(child: string, parent: string): boolean {
  const rel = relativePath(parent, child);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function walkTree(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const visit = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      out.push(full);
      if (entry.isDirectory() && !entry.isSymbolicLink()) visit(full);
    }
  };
  visit(dir);
  return out;
}

export function snapshot(repositoryInput: string): {
  version: 1;
  sourceCommit: string;
  repositoryInputs: Record<string, string>;
  payloadInputs: Record<string, string>;
} {
  const repository = resolve(repositoryInput);
  const git = (sub: string[]) => command(["git", "--no-optional-locks", "-C", repository, ...sub]);
  const top = realpathSync(git(["rev-parse", "--show-toplevel"]).toString("utf8").trim());
  requireCondition(top === repository, "canonical-source-root-required");
  const commit = git(["rev-parse", "HEAD"]).toString("utf8").trim();
  const status = git(["status", "--porcelain=v1", "--untracked-files=all"]);
  requireCondition(/^[0-9a-f]{40}$/.test(commit) && status.length === 0, "clean-source-commit-required");

  const inputs: Record<string, string> = {};
  const payload: Record<string, string> = {};
  const treeRaw = git(["ls-tree", "-rz", "HEAD"]);
  for (const entry of treeRaw.toString("utf8").split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const attrs = entry.slice(0, tab);
    const rel = entry.slice(tab + 1);
    const target = copiedPath(rel);
    if (target === null && !EXTRA_INPUTS.has(rel)) continue;
    const [mode, kind, blob] = attrs.split(/\s+/);
    const full = join(repository, rel);
    const info = lstatSync(full, { throwIfNoEntry: false });
    requireCondition(
      kind === "blob" &&
        (mode === "100644" || mode === "100755") &&
        info !== undefined &&
        info.isFile() &&
        !info.isSymbolicLink() &&
        isInside(realpathSync(full), repository),
      "unsafe-tracked-source-input",
    );
    const data = readFileSync(full);
    const gitBlob = createHash("sha1")
      .update(Buffer.concat([Buffer.from(`blob ${data.length}\0`), data]))
      .digest("hex");
    requireCondition(
      gitBlob === blob && Boolean(info.mode & 0o111) === (mode === "100755"),
      "tracked-source-input-differs",
    );
    const digest = createHash("sha256").update(data).digest("hex");
    inputs[rel] = digest;
    if (target !== null) payload[target] = digest;
  }

  requireCondition([...EXTRA_INPUTS].every(k => Object.hasOwn(inputs, k)), "native-build-inputs-not-tracked");

  const actual = new Set<string>(["ts/package.json", "ts/package-lock.json"]);
  for (const prefix of ["ts/src", "deploy/native", "deploy/client", "deploy/recovery"]) {
    for (const full of walkTree(join(repository, prefix))) {
      const rel = relativePath(repository, full).split("\\").join(posix.sep);
      if (copiedPath(rel) !== null) {
        const info = lstatSync(full);
        requireCondition(!info.isSymbolicLink() && isInside(realpathSync(full), repository), "unsafe-copied-source-input");
        if (!info.isDirectory()) actual.add(rel);
      }
    }
  }
  const trackedCopied = new Set(Object.keys(inputs).filter(rel => copiedPath(rel) !== null));
  requireCondition(
    actual.size === trackedCopied.size && [...actual].every(k => trackedCopied.has(k)),
    "untracked-copied-source-input",
  );
  return { version: 1, sourceCommit: commit, repositoryInputs: inputs, payloadInputs: payload };
}

export function validatePayload(
  sourceInput: string,
  sourceCommit: string,
  safePath: (value: unknown) => void,
): void {
  const source = resolve(sourceInput);
  const profilePath = join(source, "native-artifacts.json");
  if (!existsSync(profilePath)) return;
  const profile = jsonFile(profilePath);
  requireCondition(
    profile?.version === 1 &&
      profile?.artifacts &&
      typeof profile.artifacts === "object" &&
      !Array.isArray(profile.artifacts) &&
      Object.keys(profile.artifacts).length === REQUIRED.size &&
      [...REQUIRED].every(k => Object.hasOwn(profile.artifacts, k)),
    "complete-native-profile-required",
  );
  const provPath = join(source, "source-provenance.json");
  const provInfo = lstatSync(provPath, { throwIfNoEntry: false });
  requireCondition(provInfo !== undefined && provInfo.isFile() && !provInfo.isSymbolicLink(), "native-source-provenance-required");
  const proof = jsonFile(provPath, 16 * 1024 * 1024);
  requireCondition(
    proof &&
      typeof proof === "object" &&
      Object.keys(proof).sort().join(",") === "payloadInputs,repositoryInputs,sourceCommit,version" &&
      proof.version === 1 &&
      proof.sourceCommit === sourceCommit &&
      proof.repositoryInputs &&
      typeof proof.repositoryInputs === "object" &&
      Object.keys(proof.repositoryInputs).length > 0 &&
      proof.payloadInputs &&
      typeof proof.payloadInputs === "object" &&
      Object.keys(proof.payloadInputs).length > 0,
    "native-source-provenance-required",
  );
  for (const [rel, digest] of Object.entries<unknown>(proof.repositoryInputs)) {
    safePath(rel);
    requireCondition(typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest), "invalid-native-source-input");
  }
  const expected: Record<string, string> = {};
  for (const [rel, digest] of Object.entries<string>(proof.repositoryInputs)) {
    const target = copiedPath(rel);
    if (target !== null) expected[target] = digest;
  }
  requireCondition(
    Object.keys(expected).length === Object.keys(proof.payloadInputs).length &&
      Object.entries(expected).every(([k, v]) => proof.payloadInputs[k] === v),
    "native-source-provenance-differs",
  );
  const actual = new Set<string>(["app/ts/package.json", "app/ts/package-lock.json"]);
  for (const prefix of ["app/ts/src", "native", "client", "recovery"]) {
    for (const full of walkTree(join(source, prefix))) {
      const info = lstatSync(full);
      if (!info.isDirectory()) {
        actual.add(relativePath(source, full).split("\\").join(posix.sep));
      }
    }
  }
  const expectedSet = new Set(Object.keys(expected));
  requireCondition(
    actual.size === expectedSet.size && [...actual].every(k => expectedSet.has(k)),
    "native-source-file-set-differs",
  );
  const realSource = realpathSync(source);
  for (const [rel, digest] of Object.entries(expected)) {
    safePath(rel);
    const full = join(source, rel);
    const info = lstatSync(full, { throwIfNoEntry: false });
    requireCondition(
      info !== undefined &&
        info.isFile() &&
        !info.isSymbolicLink() &&
        isInside(realpathSync(full), realSource) &&
        sha(full) === digest,
      "native-source-file-differs",
    );
  }
}
