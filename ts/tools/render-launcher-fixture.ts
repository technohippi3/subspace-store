/** Render disposable native service units for the launcher fixture. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "../../deploy/native/units.ts";

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable((value as Record<string, unknown>)[key])]));
  return value;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(stable(value)) + "\n", { mode: 0o644 });
}

function main(): void {
  const [identifier, output] = process.argv.slice(2);
  if (!identifier || !output || !ID.test(identifier)) throw Error("usage: render-launcher-fixture.ts FIXTURE_ID OUTPUT_DIRECTORY");
  const inside = `/tmp/subspace-native-launcher-${identifier}`;
  const release = `${inside}/release`, current = `${inside}/current`, etc = `${inside}/etc`, base = `${inside}/base`, runtime = `${inside}/runtime`;
  const command = (role: string) => ["bin/node", "fixture-service.mjs", role, "${INSTALLATION_CONFIG}"];
  const externalCredentials = { "space-cookie": `${base}/Node Data/spaced-cookie`, "at-cookie": `${base}/Node@Data/spaced-cookie` };
  const credentialNames: Record<string, string[]> = {
    store: ["operator-token", "registry-token", "recovery-ssh-key", "recovery-key"],
    subs: ["registry-token"],
    proxy: ["tls-cert", "tls-key"],
  };
  const services: Record<string, unknown> = {};
  for (const role of ["store", "subs", "proxy"]) services[role] = {
    user: `subspace-${role}`, group: `subspace-${role}`, command: command(role),
    credentials: Object.fromEntries(credentialNames[role]!.map(name => [name, name])),
    ...role === "store" ? { externalCredentials } : {},
  };
  const config: Record<string, unknown> = {
    version: 1, installation: "fixture", network: "regtest", baseDirectory: base, releaseDirectory: `${inside}/releases`, currentPath: current,
    runtimeDirectory: runtime, trustKey: `${etc}/release-trust.pem`, storeConfig: `${etc}/store.json`, runnerConfig: `${etc}/runner.json`,
    secretsConfig: `${etc}/secrets.json`, recoveryConfig: `${etc}/recovery-maintenance.json`, walletBackupDirectory: `${base}/onboarding`, minimumFreeBytes: 0,
    services,
    commands: { preflight: [], reconcile: [], controllerReadiness: [] },
    operator: { url: "http://127.0.0.1:9000", credentialFile: `${runtime}/operator` }, publicOrigin: "https://fixture.test",
    tls: { certificateFile: `${runtime}/proxy/tls-cert`, privateKeyFile: `${runtime}/proxy/tls-key`, caFile: `${etc}/tls-ca.pem`, listenPort: 8443, listenAddress: "127.0.0.1" },
  };
  const roles: Record<string, unknown> = { maintenance: Object.fromEntries(credentialNames.store!.map(name => [name, {}])) };
  for (const role of ["store", "subs", "proxy"]) roles[role] = Object.fromEntries(credentialNames[role]!.map(name => [name, {}]));
  const secrets = { version: 1, source: "infisical", endpoint: "https://secrets.fixture.test", projectId: "fixture-project", environment: "fixture",
    outputRoot: "/run/subspace-secrets-fixture", caFile: `${etc}/secrets-ca.pem`, roles };
  const renderedInput = { ...config, _file: `${etc}/installation.json` };
  mkdirSync(output, { recursive: true });
  for (const [directory, secretInput] of [["units", secrets], ["units-attended", { ...secrets, source: "attended" }]] as const) {
    const rendered = render(renderedInput, release, secretInput);
    const unitsDirectory = join(output, directory);
    mkdirSync(unitsDirectory, { recursive: true });
    for (const [name, text] of Object.entries(rendered)) writeFileSync(join(unitsDirectory, name), text);
  }
  writeJson(join(output, "installation.json"), config);
  writeJson(join(output, "secrets.json"), secrets);
}

main();
