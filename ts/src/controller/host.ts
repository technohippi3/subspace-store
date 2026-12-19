import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Effect } from "effect";
import type { RecoveryInventory } from "../application/reconciliation-records.ts";
import { ownConfiguredRunnerInstallation, InstallationBusyError } from "../runtime/installation-fence.ts";
import { backendReference, RecoveryCommand, type RecoveryBackendReference } from "../storage/ssh-journal.ts";
import { BoundController } from "./issuance.ts";
import { ControllerError, refuse } from "./errors.ts";
import { FileControllerJournal, RemoteControllerJournal, type ControllerJournal } from "./journal.ts";
import type { OrderStatus } from "../order.ts";
import type { Batch } from "./records.ts";
import type { ControllerPorts, Lookup, OrderBinding, RegistryPort, Result } from "./ports.ts";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Fixed read-only store recovery view. Only an actual instance of this class
 * is permitted through an active recovery.json marker; duck-typed or caller
 * flag substitutes are refused. */
export class RecoveryInventoryRegistry implements RegistryPort {
  readonly boundEntries = true;
  readonly offlineRecovery = true as const;
  readonly inventory: RecoveryInventory;
  readonly network: "main" | "regtest";
  constructor(inventory: RecoveryInventory, network: "main" | "regtest" = "regtest") {
    if (!inventory || typeof inventory !== "object" || Array.isArray(inventory) || inventory.version !== 1 ||
        typeof inventory.store !== "string" || !inventory.store || (network !== "main" && network !== "regtest")) {
      throw new ConfigError("invalid recovery inventory");
    }
    this.inventory = inventory;
    this.network = network;
  }
  status() {
    return {
      chain: {
        network: this.network,
        best_block_hash: this.inventory.tipHash,
        blocks: this.inventory.tipHeight,
      },
    };
  }
  journalOkCheck(_oid: string): boolean { return false; }
  failing() { return Effect.fail(new ControllerError({ code: "refused", message: "offline recovery registry cannot prepare or send" })); }
  lookup(batch: Batch): Result<Lookup> {
    const entry = batch.entry_key ? this.inventory.entries.find(row => row.entry === batch.entry_key) : undefined;
    if (!entry) return Effect.succeed({ found: false as const });
    if (entry.superseded) {
      return Effect.fail(new ControllerError({ code: "refused", message: "superseded recovery entry cannot be looked up as ordinary entry" }));
    }
    return Effect.succeed({
      found: true as const, acknowledged: true, entry: entry.entry, space: entry.space, root: entry.root,
      oids: [...entry.oids], phase: entry.closed ? "closed" as const : entry.delegate ? "armed" as const : "open" as const,
      batchable: false, delegate: entry.delegate,
    });
  }
  enter() { return Effect.fail(new ControllerError({ code: "refused", message: "offline recovery registry is read-only" })); }
  arm() { return Effect.fail(new ControllerError({ code: "refused", message: "offline recovery registry is read-only" })); }
  close() { return Effect.fail(new ControllerError({ code: "refused", message: "offline recovery registry is read-only" })); }
  order(_batch: Batch, oid: string): Result<OrderBinding> {
    const row = this.inventory.orders.find(item => item.id === oid);
    if (!row) return Effect.fail(new ControllerError({ code: "invalid", message: `missing recovery order ${oid}` }));
    return Effect.succeed({ oid: row.id, name: row.handle, recipient_spk: row.recipient, status: row.status as OrderStatus });
  }
}

import { validProver, type BatchProverConfig } from "./prover-http.ts";

export interface HostConfig {
  readonly prover?: BatchProverConfig;
  readonly version?: number;
  readonly network: "regtest" | "mainnet";
  readonly maintenance_lock?: string;
  readonly recovery_backend?: RecoveryBackendReference;
  readonly store: {
    readonly implementation?: "python" | "typescript";
    readonly url: string;
    readonly operator_token_file: string;
    readonly db: string;
    readonly journal_dir: string;
  };
  readonly controller: {
    readonly dir: string;
    readonly journal_dir: string;
    readonly journal_name?: string;
    readonly operator_wallet: string;
    readonly snapshot_dir?: string;
  };
  readonly bitcoind: { readonly url: string; readonly cookie_file: string };
  readonly spaced: { readonly url: string; readonly cookie_file: string };
  readonly subs: {
    readonly url: string;
    readonly write_url?: string;
    readonly data_dir: string;
    readonly stop_command: readonly string[];
    readonly start_command: readonly string[];
    readonly command_timeout?: number;
    readonly ready_timeout?: number;
    readonly capabilities: { readonly attach_txid: boolean };
  };
  readonly relay: { readonly url: string };
  readonly verifier: string;
  readonly public_pilot?: Readonly<Record<string, unknown>>;
  readonly private_purchase?: Readonly<Record<string, unknown>>;
}

type FieldKind = "path" | "url" | "name" | "command" | "seconds";
const KEYS: readonly (readonly [readonly string[], FieldKind, boolean])[] = [
  [["store", "url"], "url", true], [["store", "operator_token_file"], "path", true],
  [["store", "db"], "path", true], [["store", "journal_dir"], "path", true],
  [["controller", "dir"], "path", true], [["controller", "journal_dir"], "path", true],
  [["controller", "journal_name"], "name", false],
  [["controller", "operator_wallet"], "name", true],
  [["controller", "snapshot_dir"], "path", false],
  [["bitcoind", "url"], "url", true], [["bitcoind", "cookie_file"], "path", true],
  [["spaced", "url"], "url", true], [["spaced", "cookie_file"], "path", true],
  [["subs", "url"], "url", true], [["subs", "write_url"], "url", false],
  [["subs", "data_dir"], "path", true],
  [["subs", "stop_command"], "command", true], [["subs", "start_command"], "command", true],
  [["subs", "command_timeout"], "seconds", false], [["subs", "ready_timeout"], "seconds", false],
  [["relay", "url"], "url", true], [["verifier"], "path", true],
];

const WHAT: Record<FieldKind, string> = {
  path: "a non-empty path",
  name: "a non-empty name",
  url: "an http or https URL with a host and no credentials, query or fragment",
  command: "a non-empty list of non-empty strings, run without a shell",
  seconds: "a number of seconds above 0 and at most 86400",
};

function validHostUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value.length || value !== value.trim() || /[\s\0]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    const rawHostPort = value.slice(parsed.protocol.length + 2).split("/")[0] ?? "";
    const colon = rawHostPort.startsWith("[") ? rawHostPort.indexOf("]:") : rawHostPort.indexOf(":");
    if (colon >= 0) {
      const portText = rawHostPort.slice(rawHostPort.startsWith("[") ? colon + 2 : colon + 1);
      if (!/^[0-9]+$/.test(portText)) return false;
      const port = Number(portText);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function valueOk(kind: FieldKind, value: unknown): boolean {
  if (kind === "path" || kind === "name") {
    return typeof value === "string" && value.trim() === value && value.length > 0 && !value.includes("\0");
  }
  if (kind === "url") return validHostUrl(value);
  if (kind === "command") {
    return Array.isArray(value) && value.length > 0 && value.every(part => typeof part === "string" && part.length > 0 && !part.includes("\0"));
  }
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 86400;
}

/** Validate host configuration lazily before touching any filesystem, lock or RPC. */
export function checkHostConfig(raw: unknown): HostConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("the configuration must be a JSON object");
  }
  const config = raw as Record<string, unknown>;
  if (config.network !== "regtest" && config.network !== "mainnet") {
    throw new ConfigError("network must be regtest or mainnet");
  }
  for (const [path, kind, required] of KEYS) {
    const section = path.length > 1 ? config[path[0]!] : config;
    if (path.length > 1 && (!section || typeof section !== "object" || Array.isArray(section))) {
      throw new ConfigError(`configuration has no ${path[0]}`);
    }
    const container = section as Record<string, unknown>;
    const leaf = path[path.length - 1]!;
    if (!(leaf in container)) {
      if (required) throw new ConfigError(`configuration has no ${path.join(".")}`);
      continue;
    }
    if (!valueOk(kind, container[leaf])) {
      throw new ConfigError(`${path.join(".")} must be ${WHAT[kind]}`);
    }
  }
  if ("prover" in config && (!validProver(config.prover) || !("recovery_backend" in config))) {
    throw new ConfigError("controller proving requires the pinned provider contract and remote recovery");
  }
  const subs = config.subs as Record<string, unknown>;
  if (config.prover && (subs.write_url ?? subs.url) !== subs.url)
    throw new ConfigError("controller proving requires a single native endpoint");
  const capabilities = subs.capabilities;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities) ||
      typeof (capabilities as Record<string, unknown>).attach_txid !== "boolean") {
    throw new ConfigError("subs.capabilities.attach_txid must be true or false");
  }
  const store = config.store as Record<string, unknown>;
  const implementation = store.implementation ?? "python";
  if (implementation !== "python" && implementation !== "typescript") {
    throw new ConfigError("store.implementation must be python or typescript");
  }
  const controller = config.controller as Record<string, unknown>;
  if ("recovery_backend" in config) {
    let validatedBackend: RecoveryBackendReference;
    try {
      validatedBackend = backendReference(config.recovery_backend);
    } catch (error) {
      throw new ConfigError(error instanceof Error ? error.message : "invalid recovery backend reference");
    }
    if (config.version !== 2 || store.implementation !== "typescript" ||
        typeof controller.snapshot_dir !== "string" || !isAbsolute(controller.snapshot_dir)) {
      throw new ConfigError("recovery_backend requires version 2, the TypeScript store and an explicit absolute controller.snapshot_dir");
    }
    return { ...(config as unknown as HostConfig), recovery_backend: validatedBackend };
  }
  return config as unknown as HostConfig;
}

function mapHostError(error: unknown): InstallationBusyError | ConfigError | ControllerError {
  if (error instanceof InstallationBusyError || error instanceof ConfigError || error instanceof ControllerError) return error;
  return new ControllerError({ code: "unavailable", message: error instanceof Error ? error.message : String(error) });
}

/** Build and open the TypeScript host controller under the configured installation fence.
 * When recovery_backend is present, RemoteControllerJournal is required with zero local fallback. */
export function openHostController(
  rawConfig: unknown,
  registry: RegistryPort | null,
  portsOverride?: Partial<ControllerPorts>,
) {
  return Effect.gen(function* () {
    const config = yield* Effect.try({
      try: () => {
        const checkedConfig = checkHostConfig(rawConfig);
        if (checkedConfig.store.implementation !== "typescript") {
          throw new ConfigError("TypeScript host controller requires store.implementation = typescript");
        }
        return checkedConfig;
      },
      catch: mapHostError,
    });
    const isOfflineRecovery = registry instanceof RecoveryInventoryRegistry;
    yield* Effect.acquireRelease(
      Effect.try({
        try: () => ownConfiguredRunnerInstallation(config as unknown as Record<string, unknown>, isOfflineRecovery),
        catch: mapHostError,
      }),
      release => Effect.sync(release),
    );
    yield* Effect.try({
      try: () => mkdirSync(config.controller.dir, { recursive: true, mode: 0o700 }),
      catch: mapHostError,
    });
    const makeJournal = (): ControllerJournal => {
      if (config.recovery_backend) {
        const command = new RecoveryCommand(
          config.recovery_backend.node,
          config.recovery_backend.client,
          config.recovery_backend.config,
        );
        const journal = new RemoteControllerJournal(command);
        // Establish live remote availability during open; never fall back to local journal_dir.
        journal.entries();
        return journal;
      }
      return new FileControllerJournal(config.controller.journal_dir, config.controller.journal_name ?? "runner");
    };
    const unavailable = () => Effect.fail(new ControllerError({ code: "unavailable", message: "host port not wired" }));
    const activeRegistry: RegistryPort = registry ?? {
      boundEntries: true,
      failing: unavailable,
      lookup: unavailable,
      enter: unavailable,
      arm: unavailable,
      close: unavailable,
      order: unavailable,
    };
    const ports: ControllerPorts = {
      registry: activeRegistry,
      delegate: unavailable,
      height: () => Effect.succeed(0),
      broadcast: unavailable,
      capture: () => Effect.succeed(null),
      ...portsOverride,
    };
    const controller = yield* BoundController.open({
      database: join(config.controller.dir, "controller.db"),
      makeJournal,
      proverLockPath: join(config.controller.dir, "prover.lock"),
    }, ports);
    return { config, controller, offlineRecovery: isOfflineRecovery };
  });
}

/** Offline recovery runner wrapper: exposes status/restore inspection while refusing any prepare, sign or send. */
export class OfflineRecoveryRunner {
  readonly registry: RecoveryInventoryRegistry;
  constructor(registry: unknown) {
    if (!(registry instanceof RecoveryInventoryRegistry)) {
      refuse("invalid runner network or offline recovery capability", "invalid");
    }
    this.registry = registry;
  }
  private forbidSend(): never {
    refuse("offline recovery cannot prepare, sign or send");
  }
  prepare(): never { return this.forbidSend(); }
  issue(): never { return this.forbidSend(); }
  resume(): never { return this.forbidSend(); }
  rebroadcast(): never { return this.forbidSend(); }
  refund(): never { return this.forbidSend(); }
  broadcastRefund(): never { return this.forbidSend(); }
}
