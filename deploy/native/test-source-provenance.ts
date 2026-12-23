import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { test, type TestContext } from "node:test";
import { Refused } from "./common.ts";
import { safePath } from "./release.ts";
import { copiedPath, EXTRA_INPUTS, REQUIRED, snapshot, validatePayload } from "./source-provenance.ts";

function makeGitFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "subspace-source-provenance-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, "repository");
  mkdirSync(repository);

  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "subspace_store_coordinator",
    GIT_AUTHOR_EMAIL: "subspace-store-coordinator@localhost",
    GIT_COMMITTER_NAME: "subspace_store_coordinator",
    GIT_COMMITTER_EMAIL: "subspace-store-coordinator@localhost",
  });

  const write = (filePath: string, content: string) => {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
    chmodSync(filePath, 0o644);
  };
  const writeJson = (filePath: string, value: unknown) => write(filePath, JSON.stringify(value) + "\n");
  const git = (...args: string[]) => {
    const res = spawnSync("git", ["-C", repository, ...args], { env, timeout: 10_000 });
    assert.equal(res.status, 0, res.stderr?.toString());
    return res.stdout;
  };

  const files: Record<string, string> = {
    "ts/package.json": "{}\n",
    "ts/package-lock.json": "{}\n",
    "ts/src/main.ts": "export const fixture = true;\n",
    "deploy/native/application.ts": "export const nativeFixture = true;\n",
    "deploy/client/application.mjs": "export const clientFixture = true;\n",
    "deploy/recovery/application.ts": "export const recoveryFixture = true;\n",
  };
  for (const rel of EXTRA_INPUTS) {
    files[rel] ??= "# tracked build input fixture\n";
  }
  for (const [rel, content] of Object.entries(files)) {
    write(join(repository, rel), content);
  }
  git("init", "--template=", "-q");
  git("add", ".");
  git("-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-qm", "Record source provenance fixture");

  const payload = (proof: ReturnType<typeof snapshot>) => {
    const destination = join(root, "payload");
    mkdirSync(destination);
    for (const rel of Object.keys(proof.repositoryInputs)) {
      const target = copiedPath(rel);
      if (target !== null) {
        const out = join(destination, target);
        mkdirSync(dirname(out), { recursive: true });
        copyFileSync(join(repository, rel), out);
      }
    }
    writeJson(join(destination, "source-provenance.json"), proof);
    writeJson(join(destination, "native-artifacts.json"), {
      version: 1,
      artifacts: Object.fromEntries([...REQUIRED].map(name => [name, {}])),
    });
    return destination;
  };

  return { root, repository, write, writeJson, git, payload };
}

test("clean snapshot and copied payload validate", t => {
  const f = makeGitFixture(t);
  const proof = snapshot(f.repository);
  assert.equal(proof.sourceCommit, f.git("rev-parse", "HEAD").toString("utf8").trim());
  const expected = createHash("sha256").update(readFileSync(join(f.repository, "ts/src/main.ts"))).digest("hex");
  assert.equal(proof.repositoryInputs["ts/src/main.ts"], expected);
  assert.equal(proof.payloadInputs["app/ts/src/main.ts"], expected);
  assert.equal(
    proof.repositoryInputs["ts/tools/build-native-export.ts"],
    createHash("sha256").update(readFileSync(join(f.repository, "ts/tools/build-native-export.ts"))).digest("hex"),
  );
  assert.equal(copiedPath("ts/tools/build-native-export.ts"), null);
  assert.ok(Object.hasOwn(proof.payloadInputs, "native/application.ts"));
  assert.ok(Object.keys(proof.repositoryInputs).every(p => !isAbsolute(p)));
  validatePayload(f.payload(proof), proof.sourceCommit, safePath);
});

test("dirty or ignored untracked copied source refuses", t => {
  const f = makeGitFixture(t);
  const source = join(f.repository, "ts/src/main.ts");
  const original = readFileSync(source, "utf8");
  f.write(source, original + "// changed fixture\n");
  assert.throws(() => snapshot(f.repository), (err: any) => err instanceof Refused && err.code === "clean-source-commit-required");
  f.write(source, original);
  f.write(join(f.repository, ".git/info/exclude"), "ignored-source.ts\n");
  f.write(join(f.repository, "deploy/native/ignored-source.ts"), "export const ignored = true;\n");
  assert.equal(f.git("status", "--porcelain=v1", "--untracked-files=all").length, 0);
  assert.throws(() => snapshot(f.repository), (err: any) => err instanceof Refused && err.code === "untracked-copied-source-input");
});

test("changed payload or wrong source commit refuses", t => {
  const f = makeGitFixture(t);
  const proof = snapshot(f.repository);
  const destination = f.payload(proof);
  assert.throws(
    () => validatePayload(destination, "0".repeat(40), safePath),
    (err: any) => err instanceof Refused && err.code === "native-source-provenance-required",
  );
  f.write(join(destination, "app/ts/src/main.ts"), "export const fixture = false;\n");
  assert.throws(
    () => validatePayload(destination, proof.sourceCommit, safePath),
    (err: any) => err instanceof Refused && err.code === "native-source-file-differs",
  );
});

test("present incomplete or extra inventory cannot use generic path", t => {
  const f = makeGitFixture(t);
  const generic = join(f.root, "generic");
  mkdirSync(generic);
  f.write(join(generic, "application.txt"), "generic archive fixture\n");
  validatePayload(generic, "0".repeat(40), safePath);
  for (const variant of ["missing", "extra"] as const) {
    const artifacts: Record<string, unknown> = Object.fromEntries([...REQUIRED].map(name => [name, {}]));
    if (variant === "missing") {
      delete artifacts[[...REQUIRED].sort()[0]!];
    } else {
      artifacts.unexpected = {};
    }
    f.writeJson(join(generic, "native-artifacts.json"), { version: 1, artifacts });
    assert.throws(
      () => validatePayload(generic, "0".repeat(40), safePath),
      (err: any) => err instanceof Refused && err.code === "complete-native-profile-required",
    );
  }
});
