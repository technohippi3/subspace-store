/** Render installer-owned native service and credential-fetch units. */
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readJsonFile, require } from "./service-launch.ts";

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;

type RecordValue = Record<string, any>;

function fetchCommand(release: string, configPath: string, role: string): string {
  return `${join(release, "bin/node")} ${join(release, "native/fetch-secrets.ts")} --config ${configPath} --role ${role}`;
}

function serviceCommand(current: string, configPath: string, role: string): string {
  return `${join(current, "bin/node")} ${join(current, "native/service-launch.ts")} --config ${configPath} ${role}`;
}

function insertService(lines: string[], line: string): void {
  lines.splice(lines.length - 2, 0, line);
}

function purePosixPath(value: string): string {
  if (!value.startsWith("/")) return value;
  const root = value.startsWith("//") && !value.startsWith("///") ? "//" : "/";
  const parts = value.split("/").filter(part => part !== "" && part !== ".");
  return root === "//" ? `//${parts.join("/")}` : `/${parts.join("/")}`;
}

export function render(config: RecordValue, releaseInput: string, secrets: RecordValue): Record<string, string> {
  const rendered: Record<string, string> = {};
  const secretRoot = purePosixPath(String(secrets.outputRoot));
  const parts = secretRoot.split("/");
  require(isAbsolute(secretRoot) && parts[0] === "" && parts[1] === "run" && parts.length > 2 && parts.slice(2).every(part => ID.test(part)), "runtime-storage-required");
  const runtimeDirectory = parts.slice(2).join("/");
  require(Object.hasOwn(secrets.roles, "maintenance"), "missing-maintenance-secrets");
  for (const role of Object.keys(secrets.roles)) {
    const fetchName = `subspace-secrets-${config.installation}-${role}.service`;
    const lines = ["[Unit]", "Description=Fetch installation runtime credentials", "After=network-online.target", "Wants=network-online.target",
      "[Service]", "Type=oneshot", "User=subspace-secrets", "Group=subspace-secrets", "UMask=0077", "TimeoutStartSec=30",
      `RuntimeDirectory=${runtimeDirectory}`, "RuntimeDirectoryMode=0700", "RuntimeDirectoryPreserve=yes",
      "PrivateTmp=yes", "ProtectSystem=strict", "ProtectHome=yes", "NoNewPrivileges=yes", `ReadWritePaths=${secretRoot}`,
      `ExecStart=${fetchCommand(releaseInput, config.secretsConfig, role)}`];
    if (secrets.source === "infisical") lines.push(`LoadCredentialEncrypted=bootstrap:/etc/credstore.encrypted/subspace-${config.installation}-infisical.cred`);
    else {
      lines[lines.length - 1] = `ExecStart=${fetchCommand(releaseInput, "%d/source-config", role)}`;
      lines.push(`LoadCredential=source-config:${config.secretsConfig}`);
      for (const name of Object.keys(secrets.roles[role])) lines.push(`LoadCredential=offline-${name}:${config.runtimeDirectory}/attended/${role}/${name}`);
    }
    rendered[fetchName] = lines.join("\n") + "\n";
  }
  for (const [role, service] of Object.entries<RecordValue>(config.services)) {
    require(Object.hasOwn(secrets.roles, role), "missing-service-secrets");
    const fetchName = `subspace-secrets-${config.installation}-${role}.service`;
    const name = `subspace-${config.installation}-${role}.service`;
    const lines = ["[Unit]", `Description=Native installation ${role}`, `Requires=${fetchName}`, `After=${fetchName}`,
      "[Service]", "Type=simple", `User=${service.user}`, `Group=${service.group}`, "UMask=0077",
      "Environment=PYTHONDONTWRITEBYTECODE=1",
      `ExecStart=${serviceCommand(config.currentPath, config._file, role)}`,
      "Restart=on-failure", "RestartPreventExitStatus=75", "RestartSec=2", "TimeoutStopSec=30", "KillMode=control-group",
      "PrivateTmp=yes", "ProtectSystem=strict", "ProtectHome=yes", "NoNewPrivileges=yes", "PrivateMounts=yes",
      `ReadWritePaths=${config.baseDirectory}`, "[Install]", "WantedBy=multi-user.target"];
    if (role === "proxy") {
      insertService(lines, "AmbientCapabilities=CAP_NET_BIND_SERVICE");
      insertService(lines, "CapabilityBoundingSet=CAP_NET_BIND_SERVICE");
    }
    for (const [credential, output] of Object.entries<string>(service.credentials)) {
      require(Object.hasOwn(secrets.roles[role], output), "missing-service-secret");
      insertService(lines, `LoadCredential=${credential}:${secretRoot}/${role}/${output}`);
    }
    for (const [credential, source] of Object.entries<string>(service.externalCredentials ?? {})) insertService(lines, `LoadCredential=${credential}:${source}`);
    if (role === "subs") insertService(lines, "Environment=RUST_LOG=error");
    rendered[name] = lines.join("\n") + "\n";
  }
  return rendered;
}

function argument(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  require(index >= 0 && argv[index + 1] !== undefined);
  return argv[index + 1]!;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv[0] === "render") {
    const config = readJsonFile(argument(argv, "--config")) as RecordValue;
    config._file = argument(argv, "--config");
    if (argv.includes("--secrets-config")) config.secretsConfig = argument(argv, "--secrets-config");
    const secrets = argv.includes("--secrets-stdin") ? JSON.parse(readFileSync(0, "utf8")) as RecordValue : readJsonFile(argument(argv, "--secrets")) as RecordValue;
    const rendered = render(config, argument(argv, "--release"), secrets);
    process.stdout.write(JSON.stringify(rendered) + "\n");
    return;
  }
  throw Error("invalid unit renderer command");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
