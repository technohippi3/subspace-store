import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function rows(directory: string): Record<string, { mode: number; bytes: string }> {
  return Object.fromEntries(readdirSync(directory).sort().map(name => {
    const path = join(directory, name), info = lstatSync(path);
    assert.ok(info.isFile() && !info.isSymbolicLink(), `${path} is not a regular generated file`);
    return [name, { mode: info.mode & 0o777, bytes: readFileSync(path, "utf8") }];
  }));
}

test("O141: native profile moves prover access to the runner and preserves all other reference bytes", (t) => {
  const repository = resolve(import.meta.dirname, "../../..");
  const referenceBytes = readFileSync(new URL("../fixtures/native-profile-reference.json", import.meta.url));
  assert.equal(createHash("sha256").update(referenceBytes).digest("hex"), "a8216cc6b5b26cd822214c3fdd7830b0be75b31b92994a51e6b94c54d50960da");
  const reference = JSON.parse(referenceBytes.toString("utf8")) as {
    inputs: Record<string, string>;
    outputs: Record<string, ReturnType<typeof rows>>;
    mutations: Record<string, boolean>;
  };
  // Keep the independently captured baseline immutable. Apply only the
  // three expected wire changes to its exact serialized output.
  for (const output of Object.values(reference.outputs)) {
    const host = output["installation.json"]!, runner = output["runner.json"]!, secrets = output["secrets.json"]!;
    const { proverUrl, currentPath } = JSON.parse(host.bytes);
    const role = JSON.parse(secrets.bytes).outputRoot + "/maintenance";
    const prover = { auth: "bearer", endpoint: proverUrl, jobIdFormat: "input-sha256",
      token_file: role + "/prover-token", verifier: currentPath + "/bin/subspace-export" };
    host.bytes = host.bytes.replace(`"proverUrl":${JSON.stringify(proverUrl)},`, "");
    runner.bytes = runner.bytes.replace(/"(public_pilot|recovery_backend)":/, `"prover":${JSON.stringify(prover)},$&`);
    secrets.bytes = secrets.bytes.replace(/"maintenance":\{"operator-token":\{[^}]+\},/, section =>
      section + section.slice('"maintenance":{'.length).replaceAll("operator-token", "prover-token"));
  }
  assert.equal(spawnSync(process.execPath, ["--version"], { encoding: "utf8" }).stdout.trim(), "v24.14.0");
  const generator = join(repository, "deploy/native/profile.ts");
  const work = mkdtempSync(join(tmpdir(), "native-profile-generate-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  for (const [name, bytes] of Object.entries(reference.inputs)) writeFileSync(join(work, name), bytes, { mode: 0o600 });
  for (const fixture of ["regtest", "mainnet", "unicode", "big-integer", "control-escape"] as const) {
    const output = join(work, fixture === "unicode" ? "generated-é😀" : `generated-${fixture}`);
    const input = join(work, `input-${fixture}.json`);
    const argumentsList = fixture === "regtest" ? ["--input", input, "--output", output] : [`--output=${output}`, `--input=${input}`];
    const result = spawnSync(process.execPath, [generator, ...argumentsList], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.startsWith('{"ok": true, "profile": "existing-native-linux-x86_64-systemd255", '));
    const receipt = JSON.parse(result.stdout) as Record<string, unknown>;
    assert.deepEqual({ ...receipt, generatedDirectory: null }, {
      ok: true, profile: "existing-native-linux-x86_64-systemd255", configurationDirectory: "/etc/subspace-store/fixture",
      generatedDirectory: null, admissionConfigured: false,
    });
    assert.equal(receipt.generatedDirectory, output);
    if (fixture === "unicode") {
      assert.ok(!result.stdout.includes("é😀"));
      assert.ok(result.stdout.includes("\\u00e9\\ud83d\\ude00"));
    }
    assert.deepEqual(rows(output), reference.outputs[fixture]);
    if (fixture === "regtest") {
      const installation = JSON.parse(readFileSync(join(output, "installation.json"), "utf8")) as Record<string, any>;
      assert.deepEqual(installation.commands.preflight, ["bin/node", "native/host-preflight.ts", "--config", "${INSTALLATION_CONFIG}"]);
      assert.deepEqual(installation.commands.reconcile, ["bin/node", "native/reconcile.ts", "--config", "${INSTALLATION_CONFIG}"]);
      assert.deepEqual(installation.commands.controllerReadiness, ["bin/node", "native/controller-readiness.ts", "--config", "${INSTALLATION_CONFIG}"]);
    }
    if (fixture === "big-integer") {
      const admission = readFileSync(join(output, "admission-input.json"), "utf8");
      assert.ok(admission.includes("9007199254740993"));
      assert.ok(!admission.includes("9007199254740992"));
    }
    if (fixture === "control-escape") {
      const secrets = readFileSync(join(output, "secrets.json"), "utf8");
      assert.ok(secrets.includes("\\u007f"));
      assert.ok(!secrets.includes("\x7f"));
    }
    assert.equal(lstatSync(output).mode & 0o777, 0o755);
    console.log(`native profile generator matched updated bytes for ${fixture}`);
  }
  const linkedNative = join(work, "current");
  symlinkSync(join(repository, "deploy/native"), linkedNative, "dir");
  const linkedOutput = join(work, "generated-through-current");
  const linked = spawnSync(process.execPath, [join(linkedNative, "profile.ts"), "--input", join(work, "input-regtest.json"), "--output", linkedOutput], { encoding: "utf8" });
  assert.equal(linked.status, 0, linked.stderr + linked.stdout);
  assert.ok(linked.stdout.startsWith('{"ok": true, "profile": '));
  assert.equal(JSON.parse(linked.stdout).generatedDirectory, linkedOutput);
  assert.deepEqual(rows(linkedOutput), reference.outputs.regtest);
  console.log("native profile generator executed through the current directory symlink");
  for (const name of Object.keys(reference.mutations).sort()) {
    assert.equal(reference.mutations[name], false, `Python reference unexpectedly accepted mutation ${name}`);
    const output = join(work, `refused-${name}`);
    const result = spawnSync(process.execPath, [generator, "--input", join(work, `mutation-${name}.json`), "--output", output], { encoding: "utf8" });
    assert.equal(result.status, 2, `${name}: ${result.stdout}${result.stderr}`);
    assert.equal(result.stdout, '{"ok": false, "code": "explicit-native-profile-refused"}\n');
    assert.equal(result.stderr, "");
    assert.equal(existsSync(output), false, `${name} created output after refusal`);
  }
  console.log(`native profile generator matched ${Object.keys(reference.mutations).length} Python reference refusals`);
});
