import { Effect } from "effect";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { attendedRunnerConfig, parseAttendedControllerCommand } from "./controller-runner.ts";
import { strictJson } from "./controller/json.ts";
import { canonicalHandle } from "./recipient.ts";
import { ControllerError, refuse } from "./controller/errors.ts";
import { BoundController } from "./controller/issuance.ts";
import { FileControllerJournal } from "./controller/journal.ts";
import type { ControllerPorts } from "./controller/ports.ts";
import type { Batch } from "./controller/records.ts";
import { httpChainRoot, httpPreparationNative, httpPreparationRegistry } from "./controller/preparation-adapters.ts";
import { localCheckpoint } from "./controller/checkpoint.ts";
import { HttpRegistry } from "./controller/registry-client.ts";
import { kernelHttpPorts } from "./controller/kernel-adapters.ts";

interface ControllerCliConfig {
  readonly version: 1; readonly space: string;
  readonly minimumFeeRateSatVb?: number; readonly maximumFeeRateSatVb?: number;
  readonly store: { readonly url: string; readonly operatorTokenPath: string; readonly database: string; readonly journalDirectory: string };
  readonly controller: { readonly database: string; readonly journalDirectory: string; readonly journalName: string };
  readonly subs: { readonly url: string; readonly dataDirectory: string; readonly statusUrl?: string };
  readonly chain: { readonly url: string };
  readonly checkpoint: { readonly snapshotDirectory: string; readonly stopCommand: readonly string[]; readonly startCommand: readonly string[];
    readonly commandTimeoutMilliseconds?: number; readonly readyTimeoutMilliseconds?: number };
}
const invalid = (message: string): never => { throw new ControllerError({ code: "invalid", message }); };
const path = (value: unknown): value is string => typeof value === "string" && isAbsolute(value) && value.length <= 4096 && !value.includes("\0");
const command = (value: unknown): value is readonly string[] => Array.isArray(value) && value.length > 0 && value.length <= 32 &&
  value.every(part => typeof part === "string" && part.length > 0 && part.length <= 4096 && !part.includes("\0"));
function validateConfig(value: unknown): ControllerCliConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("invalid controller configuration");
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row).sort().join();
  if ((keys !== "chain,checkpoint,controller,space,store,subs,version" &&
      keys !== "chain,checkpoint,controller,maximumFeeRateSatVb,minimumFeeRateSatVb,space,store,subs,version") || row.version !== 1 ||
      typeof row.space !== "string" || !canonicalHandle("name@" + row.space)) invalid("invalid controller configuration");
  if ("minimumFeeRateSatVb" in row) attendedRunnerConfig({ version: row.version, space: row.space,
    minimumFeeRateSatVb: row.minimumFeeRateSatVb, maximumFeeRateSatVb: row.maximumFeeRateSatVb });
  for (const key of ["store", "controller", "subs", "chain", "checkpoint"] as const)
    if (!row[key] || typeof row[key] !== "object" || Array.isArray(row[key])) invalid("invalid controller configuration section");
  const store = row.store as Record<string, unknown>, controller = row.controller as Record<string, unknown>,
    subs = row.subs as Record<string, unknown>, chain = row.chain as Record<string, unknown>, checkpoint = row.checkpoint as Record<string, unknown>;
  if (Object.keys(store).sort().join() !== "database,journalDirectory,operatorTokenPath,url" || typeof store.url !== "string" ||
      !path(store.operatorTokenPath) || !path(store.database) || !path(store.journalDirectory)) invalid("invalid controller store configuration");
  if (Object.keys(controller).sort().join() !== "database,journalDirectory,journalName" || !path(controller.database) ||
      !path(controller.journalDirectory) || controller.journalName !== "controller") invalid("invalid controller database configuration");
  if (!statSync(controller.journalDirectory as string).isDirectory()) invalid("controller journal directory is unavailable");
  const subsKeys = Object.keys(subs).sort().join();
  if (!["dataDirectory,url", "dataDirectory,statusUrl,url"].includes(subsKeys) || typeof subs.url !== "string" || !path(subs.dataDirectory) ||
      (subs.statusUrl !== undefined && typeof subs.statusUrl !== "string") ||
      Object.keys(chain).sort().join() !== "url" || typeof chain.url !== "string") invalid("invalid controller native configuration");
  const checkpointKeys = Object.keys(checkpoint).sort().join();
  if (!["snapshotDirectory,startCommand,stopCommand", "commandTimeoutMilliseconds,readyTimeoutMilliseconds,snapshotDirectory,startCommand,stopCommand"].includes(checkpointKeys) ||
      !path(checkpoint.snapshotDirectory) || !command(checkpoint.stopCommand) || !command(checkpoint.startCommand)) invalid("invalid controller checkpoint configuration");
  return structuredClone(value) as ControllerCliConfig;
}
function kernelPorts(config: ControllerCliConfig): ControllerPorts {
  const token = Effect.try({ try: () => readFileSync(config.store.operatorTokenPath, "utf8").trim(),
    catch: () => new ControllerError({ code: "unavailable", message: "operator credential unavailable" }) });
  const registry = new HttpRegistry(config.store.url, token);
  const native = httpPreparationNative(config.subs.url);
  return {
    registry: {
      boundEntries: true,
      failing: (batch, issuing) => registry.failing(batch, issuing), lookup: batch => registry.lookup(batch), enter: batch => registry.enter(batch),
      arm: batch => registry.arm(batch), close: batch => registry.close(batch), order: (batch, oid) => registry.order(batch, oid),
      journalOk: (batch, oid) => registry.journalOk(batch, oid), certificateEvidence: batch => registry.certificateEvidence(batch),
      commitmentStatus: batch => registry.commitmentStatus(batch), reportCommitment: (batch, revision, observation) => registry.reportCommitment(batch, revision, observation),
      acceptCertificate: (batch, revision, oid, root, height, message) => registry.acceptCertificate(batch, revision, oid, root, height, message),
      deliveryStatus: (batch, oid) => registry.deliveryStatus(batch, oid),
      fulfillOrder: (batch, revision, oid, certificateHash, relayRoot, relayHeight, proofHash) =>
        registry.fulfillOrder(batch, revision, oid, certificateHash, relayRoot, relayHeight, proofHash),
      supersessionStatus: batch => registry.supersessionStatus(batch),
      acceptSupersession: (batch, proof) => registry.acceptSupersession(batch, proof),
    },
    ...kernelHttpPorts(config.subs.url),
    release: native.release,
    preparation: {
      registry: httpPreparationRegistry(config.store.url, config.store.operatorTokenPath),
      native,
      chainRoot: httpChainRoot(config.chain.url),
    },
    checkpoint: localCheckpoint({
      snapshotDirectory: config.checkpoint.snapshotDirectory, subsDataDirectory: config.subs.dataDirectory,
      storeDatabase: config.store.database, storeJournalDirectory: config.store.journalDirectory, controllerDatabase: config.controller.database, subsUrl: config.subs.statusUrl ?? config.subs.url,
      stopCommand: config.checkpoint.stopCommand, startCommand: config.checkpoint.startCommand,
      commandTimeoutMilliseconds: config.checkpoint.commandTimeoutMilliseconds, readyTimeoutMilliseconds: config.checkpoint.readyTimeoutMilliseconds,
    }),
  };
}
function batchView(batch: Batch) {
  return { bid: batch.bid, space: batch.space, state: batch.state, members: [...batch.members], root: batch.root,
    prior_root: batch.prior_root, digest: batch.digest, txid: batch.txid, mined_height: batch.mined_height, entry_key: batch.entry_key };
}
function usage(): never {
  throw new ControllerError({ code: "invalid", message: "usage: controller <config> prepare --confirm <@space> | controller <config> continue <bid> --confirm <bid> | controller <config> inspect <bid> | controller <config> issue <bid> --fee-rate <sat/vB> --confirm <bid> | controller <config> certify <bid> --confirm <bid> | controller <config> publish <bid> --confirm <bid> | controller <config> fulfill <bid> <oid> --confirm <oid>" });
}
async function main() {
  const [configPath, operation, ...rest] = process.argv.slice(2);
  if (!configPath || !path(configPath)) usage();
  const config = validateConfig(strictJson(readFileSync(configPath, "utf8")));
  const space = "@" + config.space;
  let effect: Effect.Effect<unknown, unknown, never>;
  if (operation === "prepare") {
    if (rest.length !== 2 || rest[0] !== "--confirm" || rest[1] !== space)
      invalid(`not confirmed: the space ${space} must be given exactly as --confirm; nothing was prepared`);
    effect = Effect.scoped(Effect.gen(function* () {
      const controller = yield* BoundController.open({ database: config.controller.database,
        makeJournal: () => new FileControllerJournal(config.controller.journalDirectory, config.controller.journalName) }, kernelPorts(config));
      const result = yield* controller.prepare(space);
      return { operation, ...batchView(result.batch), snapshot: { directory: result.snapshot.directory, objects: result.snapshot.objects,
        storeJournal: result.snapshot.storeJournal, controllerJournal: result.snapshot.controllerJournal } };
    }));
  } else if (operation === "continue") {
    const [bid, confirm, confirmation] = rest;
    if (typeof bid !== "string" || !/^b[1-9][0-9]*$/.test(bid) || rest.length !== 3 || confirm !== "--confirm" || confirmation !== bid)
      invalid(`not confirmed: the batch id must be given exactly as --confirm; nothing was advanced`);
    effect = Effect.scoped(Effect.gen(function* () {
      const controller = yield* BoundController.open({ database: config.controller.database,
        makeJournal: () => new FileControllerJournal(config.controller.journalDirectory, config.controller.journalName) }, kernelPorts(config));
      let batch = yield* controller.batch(bid as string);
      if (batch.state === "frozen") batch = yield* controller.stage(bid as string);
      if (batch.state === "staged") batch = yield* controller.commitLocal(bid as string);
      if (batch.state === "committed_local") batch = yield* controller.prove(bid as string);
      if (batch.state === "proved") {
        const result = yield* controller.checkpoint(bid as string);
        return { operation, ...batchView(result.batch), snapshot: { directory: result.snapshot.directory, objects: result.snapshot.objects,
          storeJournal: result.snapshot.storeJournal, controllerJournal: result.snapshot.controllerJournal } };
      }
      if (batch.state !== "checkpointed") refuse(`batch is ${batch.state}; no preparation continuation is available`);
      batch = yield* controller.repairCheckpointAcknowledgment(bid as string);
      return { operation, ...batchView(batch), alreadyCheckpointed: true };
    }));
  } else if (operation === "issue" || operation === "certify") {
    const [bid, confirm, confirmation] = rest;
    const issue = operation === "issue" ? parseAttendedControllerCommand([operation, ...rest],
      attendedRunnerConfig({ version: config.version, space: config.space, minimumFeeRateSatVb: config.minimumFeeRateSatVb,
        maximumFeeRateSatVb: config.maximumFeeRateSatVb })) : undefined;
    if (!issue && (typeof bid !== "string" || !/^b[1-9][0-9]*$/.test(bid) || rest.length !== 3 || confirm !== "--confirm" || confirmation !== bid))
      invalid(`not confirmed: the batch id must be given exactly as --confirm; nothing was ${operation === "issue" ? "issued" : "certified"}`);
    effect = Effect.scoped(Effect.gen(function* () {
      const controller = yield* BoundController.open({ database: config.controller.database,
        makeJournal: () => new FileControllerJournal(config.controller.journalDirectory, config.controller.journalName) }, kernelPorts(config));
      if (issue?.operation === "issue") {
        const current = yield* controller.batch(issue.bid);
        if (current.space !== "@" + config.space) refuse("batch belongs to a different configured space");
        const batch = yield* controller.issue(issue.bid, issue.feeRate);
        return { operation, ...batchView(batch), attempted: batch.attempted };
      }
      const certificates = yield* controller.verifyCertificates(bid as string);
      const batch = yield* controller.batch(bid as string);
      return { operation, ...batchView(batch), certificates };
    }));
  } else if (operation === "publish") {
    const [bid, confirm, confirmation] = rest;
    if (typeof bid !== "string" || !/^b[1-9][0-9]*$/.test(bid) || rest.length !== 3 || confirm !== "--confirm" || confirmation !== bid)
      invalid(`not confirmed: the batch id must be given exactly as --confirm; nothing was published`);
    effect = Effect.scoped(Effect.gen(function* () {
      const controller = yield* BoundController.open({ database: config.controller.database,
        makeJournal: () => new FileControllerJournal(config.controller.journalDirectory, config.controller.journalName) }, kernelPorts(config));
      const enrollment = yield* controller.enrollPublication(bid as string);
      const outstanding = enrollment.rows.filter(row => row.state === "outstanding").map(row => row.oid), results = [];
      for (let index = 0; index < outstanding.length; index += 100)
        results.push(yield* controller.publish(bid as string, outstanding.slice(index, index + 100)));
      const batch = yield* controller.batch(bid as string);
      return { operation, ...batchView(batch), enrolled: [...enrollment.added], outstanding, results };
    }));
  } else if (operation === "fulfill") {
    const [bid, oid, confirm, confirmation] = rest;
    if (typeof bid !== "string" || !/^b[1-9][0-9]*$/.test(bid) || typeof oid !== "string" || !/^o[1-9][0-9]{0,15}$/.test(oid) ||
        rest.length !== 4 || confirm !== "--confirm" || confirmation !== oid)
      invalid(`not confirmed: the order id must be given exactly as --confirm; nothing was fulfilled`);
    effect = Effect.scoped(Effect.gen(function* () {
      const controller = yield* BoundController.open({ database: config.controller.database,
        makeJournal: () => new FileControllerJournal(config.controller.journalDirectory, config.controller.journalName) }, kernelPorts(config));
      const delivery = yield* controller.confirmFulfillment(bid as string, oid as string);
      const batch = yield* controller.batch(bid as string);
      return { operation, ...batchView(batch), oid, delivery };
    }));
  } else if (operation === "watch") {
    const [bid, ...extra] = rest;
    if (typeof bid !== "string" || !/^b[1-9][0-9]*$/.test(bid) || extra.length) invalid("watch requires exactly one batch id");
    effect = Effect.scoped(Effect.gen(function* () {
      const controller = yield* BoundController.open({ database: config.controller.database,
        makeJournal: () => new FileControllerJournal(config.controller.journalDirectory, config.controller.journalName) }, kernelPorts(config));
      const phase = yield* controller.watch(bid as string);
      const batch = yield* controller.batch(bid as string);
      return { operation, ...batchView(batch), phase, alerts: yield* controller.alerts() };
    }));
  } else if (operation === "abort-preparation") {
    const [bid, confirm, confirmation] = rest;
    if (typeof bid !== "string" || !/^b[1-9][0-9]*$/.test(bid) || rest.length !== 3 || confirm !== "--confirm" || confirmation !== bid)
      invalid(`not confirmed: the batch id must be given exactly as --confirm; nothing was aborted`);
    effect = Effect.scoped(Effect.gen(function* () {
      const controller = yield* BoundController.open({ database: config.controller.database,
        makeJournal: () => new FileControllerJournal(config.controller.journalDirectory, config.controller.journalName) }, kernelPorts(config));
      const batch = yield* controller.abortPreparation(bid as string);
      return { operation, ...batchView(batch), aborted: true };
    }));
  } else if (operation === "inspect") {
    const [bid, ...extra] = rest;
    if (typeof bid !== "string" || !/^b[1-9][0-9]*$/.test(bid) || extra.length) invalid("inspect requires exactly one batch id");
    effect = Effect.scoped(Effect.gen(function* () {
      const controller = yield* BoundController.open({ database: config.controller.database,
        makeJournal: () => new FileControllerJournal(config.controller.journalDirectory, config.controller.journalName) }, kernelPorts(config));
      const batch = yield* controller.inspectCheckpoint(bid as string);
      return { operation, ...batchView(batch) };
    }));
  } else usage();
  const value = await Effect.runPromise(effect as Effect.Effect<unknown, unknown, never>);
  process.stdout.write(JSON.stringify(value) + "\n");
}
main().catch(error => {
  const message = error instanceof ControllerError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
  process.stderr.write(JSON.stringify({ error: message }) + "\n");
  process.exitCode = 1;
});
