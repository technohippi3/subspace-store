import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("O141: installer wrapper and launcher fixture use the TypeScript unit renderer", (t) => {
  const repository = resolve(import.meta.dirname, "../../..");
  const fixtureId = `installer${process.pid}`;
  const artifact = join(tmpdir(), `launcher-fixture-${fixtureId}`);
  const renderedFixture = spawnSync(process.execPath, [join(repository, "ts/tools/render-launcher-fixture.ts"), fixtureId, artifact], { encoding: "utf8" });
  assert.equal(renderedFixture.status, 0, renderedFixture.stderr + renderedFixture.stdout);
  const logical = join(tmpdir(), `subspace-native-launcher-${fixtureId}`);
  const release = join(logical, "release"), etc = join(logical, "etc");
  rmSync(logical, { recursive: true, force: true });
  t.after(() => rmSync(logical, { recursive: true, force: true }));
  mkdirSync(join(release, "bin"), { recursive: true });
  mkdirSync(join(release, "native"), { recursive: true });
  mkdirSync(etc, { recursive: true });
  copyFileSync(process.execPath, join(release, "bin/node"));
  chmodSync(join(release, "bin/node"), 0o755);
  for (const name of ["units.ts", "service-launch.ts", "package.json"]) copyFileSync(join(repository, "deploy/native", name), join(release, "native", name));
  const configPath = join(etc, "installation.json"), secretsPath = join(etc, "secrets.json");
  copyFileSync(join(artifact, "installation.json"), configPath);
  copyFileSync(join(artifact, "secrets.json"), secretsPath);
  chmodSync(configPath, 0o644);
  chmodSync(secretsPath, 0o644);
  const wrapper = `
import json,sys
from pathlib import Path
import units
config=json.loads(Path(sys.argv[1]).read_text());config['_file']=sys.argv[1];config['secretsConfig']=sys.argv[2]
secrets=json.loads(Path(sys.argv[2]).read_text())
print(json.dumps(units.render(config,Path(sys.argv[3]),secrets),separators=(',',':')))
`;
  const invoke = (effectiveSecretsPath: string): Record<string, string> => {
    const input = readFileSync(effectiveSecretsPath, "utf8");
    const direct = spawnSync(join(release, "bin/node"), [join(release, "native/units.ts"), "render", "--config", configPath,
      "--secrets-config", effectiveSecretsPath, "--secrets-stdin", "--release", release], { input, encoding: "utf8" });
    assert.equal(direct.status, 0, direct.stderr + direct.stdout);
    const installed = spawnSync("/usr/bin/python3", ["-c", wrapper, configPath, effectiveSecretsPath, release], {
      env: { ...process.env, PYTHONPATH: join(repository, "deploy/native") }, encoding: "utf8",
    });
    assert.equal(installed.status, 0, installed.stderr + installed.stdout);
    assert.deepEqual(JSON.parse(installed.stdout), JSON.parse(direct.stdout));
    return JSON.parse(installed.stdout) as Record<string, string>;
  };

  const ordinaryBefore = invoke(secretsPath);
  const ordinaryFetch = ordinaryBefore["subspace-secrets-fixture-store.service"]!;
  assert.ok(ordinaryFetch.includes(`ExecStart=${release}/bin/node ${release}/native/fetch-secrets.ts --config ${secretsPath} --role store`));
  assert.ok(ordinaryFetch.includes("LoadCredentialEncrypted=bootstrap:"));

  const attendedSecretsPath = join(etc, "attended-secrets.json");
  const attendedSecrets = JSON.parse(readFileSync(secretsPath, "utf8")) as Record<string, unknown>;
  attendedSecrets.source = "attended";
  writeFileSync(attendedSecretsPath, JSON.stringify(attendedSecrets), { mode: 0o644 });
  chmodSync(attendedSecretsPath, 0o644);
  const attended = invoke(attendedSecretsPath);
  const attendedFetch = attended["subspace-secrets-fixture-store.service"]!;
  assert.ok(attendedFetch.includes(`ExecStart=${release}/bin/node ${release}/native/fetch-secrets.ts --config %d/source-config --role store`));
  assert.ok(attendedFetch.includes(`LoadCredential=source-config:${attendedSecretsPath}`));
  assert.ok(attendedFetch.includes("LoadCredential=offline-operator-token:"));

  const ordinaryAfter = invoke(secretsPath);
  assert.deepEqual(ordinaryAfter, ordinaryBefore);
  assert.ok(ordinaryAfter["subspace-secrets-fixture-store.service"]!.includes(`--config ${secretsPath} --role store`));
  assert.ok(!ordinaryAfter["subspace-secrets-fixture-store.service"]!.includes(`source-config:${attendedSecretsPath}`));

  const canonicalSecrets = JSON.parse(readFileSync(secretsPath, "utf8")) as Record<string, unknown>;
  writeFileSync(secretsPath, JSON.stringify({ ...canonicalSecrets, outputRoot: `${canonicalSecrets.outputRoot}/` }), { mode: 0o644 });
  chmodSync(secretsPath, 0o644);
  try {
    assert.deepEqual(invoke(secretsPath), ordinaryBefore);
  } finally {
    writeFileSync(secretsPath, JSON.stringify(canonicalSecrets), { mode: 0o644 });
    chmodSync(secretsPath, 0o644);
  }
  console.log("O141 installer wrapper matched normal, attended, restored and trailing-slash renders");
});
