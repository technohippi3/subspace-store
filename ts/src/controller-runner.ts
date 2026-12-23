import { Effect } from "effect";
import { BoundController, type ControllerConfig } from "./controller/issuance.ts";
import { checked, ControllerError, refuse } from "./controller/errors.ts";
import type { ControllerPorts } from "./controller/ports.ts";
import type { ControllerJournal } from "./controller/journal.ts";
import type { Batch } from "./controller/records.ts";
import { canonicalHandle } from "./recipient.ts";
import { readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { pollProver, recordedProofIdentity, retrieveProverReceipt, submitProof, type ProofIdentity, type ProverState } from "./controller/prover.ts";
import { json as validateJson, type Json } from "./storage/codec.ts";

export interface AttendedRunnerConfig {
  readonly version: 1;
  readonly space: string;
  readonly minimumFeeRateSatVb: number;
  readonly maximumFeeRateSatVb: number;
  readonly prover?: { readonly endpoint: string; readonly billing: Json; readonly jobIdFormat?: "input-sha256" };
}
export type AttendedControllerCommand =
  | { readonly operation: "issue"; readonly bid: string; readonly feeRate: number }
  | { readonly operation: "resume"; readonly bid: string }
  | { readonly operation: "certify"; readonly bid: string }
  | { readonly operation: "prove"; readonly commitment: string; readonly kind: "step" | "fold"; readonly inputFile: string }
  | { readonly operation: "prover-status"; readonly commitment: string; readonly kind: "step" | "fold" }
  | { readonly operation: "prover-receipt"; readonly commitment: string; readonly kind: "step" | "fold" };
export type AttendedProverResult = ProverState & { readonly known?: boolean; readonly missing?: boolean; readonly lookupUnavailable?: boolean;
  readonly ready?: boolean; readonly jobStatus?: string | null; readonly value?: unknown };
export interface AttendedCertificateResult {
  readonly bid: string;
  readonly members: Readonly<Record<string, { readonly handle: string; readonly verified: boolean; readonly delivered: boolean }>>;
}

const invalid = (message: string): never => {
  throw new ControllerError({ code: "invalid", message });
};
const batchId = (value: string | undefined): value is string => typeof value === "string" && /^b[1-9][0-9]*$/.test(value);

export function attendedRunnerConfig(value: unknown): AttendedRunnerConfig {
  const configuredKeys = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).sort().join() : "";
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !["maximumFeeRateSatVb,minimumFeeRateSatVb,space,version", "maximumFeeRateSatVb,minimumFeeRateSatVb,prover,space,version"].includes(configuredKeys))
    invalid("invalid attended runner configuration");
  const prover = (value as { prover?: unknown }).prover;
  if (prover !== undefined) {
    if (!prover || typeof prover !== "object" || Array.isArray(prover) ||
        typeof (prover as { endpoint?: unknown }).endpoint !== "string") invalid("invalid attended prover configuration");
    const fields = Object.keys(prover as object).sort().join();
    if (fields !== "billing,endpoint" && !(fields === "billing,endpoint,jobIdFormat" &&
        (prover as { jobIdFormat?: unknown }).jobIdFormat === "input-sha256")) invalid("invalid attended prover configuration");
    try { validateJson((prover as { billing?: unknown }).billing); } catch { invalid("invalid attended prover billing context"); }
  }
  const config = value as { version: unknown; space: unknown; minimumFeeRateSatVb: unknown; maximumFeeRateSatVb: unknown };
  if (config.version !== 1 || typeof config.space !== "string" || !canonicalHandle("name@" + config.space) || !Number.isSafeInteger(config.minimumFeeRateSatVb) || !Number.isSafeInteger(config.maximumFeeRateSatVb) ||
      (config.minimumFeeRateSatVb as number) < 1 || (config.minimumFeeRateSatVb as number) > (config.maximumFeeRateSatVb as number) ||
      (config.maximumFeeRateSatVb as number) > 100000) invalid("attended runner requires a bounded issuance fee range");
  return config as AttendedRunnerConfig;
}


/** Select the bound-entry store protocol before constructing any adapter. */
export function selectTypeScriptStoreProtocol(hostConfig: unknown): "typescript" {
  const store = hostConfig && typeof hostConfig === "object" && !Array.isArray(hostConfig) ?
    (hostConfig as { store?: unknown }).store : undefined;
  const implementation = store && typeof store === "object" && !Array.isArray(store) ?
    (store as { implementation?: unknown }).implementation : undefined;
  if (implementation !== "typescript") invalid("unsupported store implementation");
  return "typescript";
}

export function parseAttendedControllerCommand(argv: readonly string[], config: AttendedRunnerConfig): AttendedControllerCommand {
  attendedRunnerConfig(config);
  const [operation, subject, ...rest] = argv;
  if (operation === "prove" || operation === "prover-status" || operation === "prover-receipt") {
    const [kind, ...tail] = rest;
    if (typeof subject !== "string" || !/^[0-9a-f]{64}$/.test(subject)) invalid("unknown attended prover commitment");
    if (kind !== "step" && kind !== "fold") invalid("unknown attended prover kind");
    if (operation === "prover-status") {
      if (tail.length) invalid("unknown attended prover status input");
      return { operation, commitment: subject as string, kind: kind as "step" | "fold" };
    }
    if (operation === "prover-receipt") {
      if (tail.length !== 2 || tail[0] !== "--confirm" || tail[1] !== subject)
        invalid(`not confirmed: the commitment ${subject} must be given exactly as --confirm; no receipt was retrieved`);
      return { operation, commitment: subject as string, kind: kind as "step" | "fold" };
    }
    const [inputFile, ...flags] = tail;
    if (typeof inputFile !== "string" || !inputFile.length || inputFile.length > 4096 || inputFile.includes("\0")) invalid("unknown attended prover input");
    if (flags.length !== 2 || flags[0] !== "--confirm" || flags[1] !== subject)
      invalid(`not confirmed: the commitment ${subject} must be given exactly as --confirm; no proof was submitted`);
    return { operation, commitment: subject as string, kind: kind as "step" | "fold", inputFile: inputFile as string };
  }
  if (operation !== "issue" && operation !== "resume" && operation !== "certify") invalid("unknown attended controller command");
  if (!batchId(subject)) invalid("unknown attended controller batch");
  const op = operation as "issue" | "resume" | "certify", id = subject as string, flags = rest;
  let feeRate: number | undefined, confirm: string | undefined;
  for (let index = 0; index < flags.length; index += 2) {
    const flag = flags[index], value = flags[index + 1];
    if (value === undefined || (flag !== "--confirm" && flag !== "--fee-rate")) invalid("unknown attended controller command input");
    if (flag === "--fee-rate") {
      if (op !== "issue" || feeRate !== undefined || !/^[0-9]+$/.test(value!)) invalid("issue requires one explicit integer fee rate");
      feeRate = Number(value);
    } else {
      if (confirm !== undefined) invalid("duplicate attended batch confirmation");
      confirm = value;
    }
  }
  if (op === "issue" && (feeRate === undefined || feeRate < config.minimumFeeRateSatVb || feeRate > config.maximumFeeRateSatVb))
    invalid("an explicit issuance fee rate within the configured bounds is required; nothing was sent");
  if (confirm !== id) invalid(`not confirmed: the batch id ${id} must be given exactly as --confirm; nothing was sent`);
  return op === "issue" ? { operation: op, bid: id, feeRate: feeRate! } : { operation: op, bid: id };
}

function releaseResume(batch: Batch): boolean {
  return ["releasing", "rebuilding", "rebuilt"].includes(batch.state) && batch.release_failed !== null;
}
function validateAttendedBatch(batch: Batch, command: AttendedControllerCommand, config: AttendedRunnerConfig): void {
  const expected = "@" + config.space;
  if (batch.space !== expected) refuse(`controller batch belongs to ${batch.space}, not configured space ${expected}; nothing was sent`);
  if (command.operation === "issue" &&
      (command.feeRate < config.minimumFeeRateSatVb || command.feeRate > config.maximumFeeRateSatVb))
    refuse("an explicit issuance fee rate within the configured bounds is required; nothing was sent");
  if (command.operation === "resume" && !releaseResume(batch) &&
      (batch.fee_rate === null || !Number.isSafeInteger(batch.fee_rate) ||
       batch.fee_rate < config.minimumFeeRateSatVb || batch.fee_rate > config.maximumFeeRateSatVb))
    refuse("the persisted issuance fee rate is not an integer within the configured bounds; nothing was sent");
}

/** Attended controller boundary for one already checkpointed or issuing batch.
 * Adapter construction is outside this seam; the command never retries a send. */
export function runAttendedController(command: AttendedControllerCommand, runnerConfig: AttendedRunnerConfig,
    config: ControllerConfig, ports: ControllerPorts): Effect.Effect<Batch | AttendedProverResult | AttendedCertificateResult, unknown, never> {
  if (!["issue", "resume", "certify", "prove", "prover-status", "prover-receipt"].includes(command.operation))
    throw new ControllerError({ code: "invalid", message: "unknown attended controller command" });
  attendedRunnerConfig(runnerConfig);
  if (command.operation === "prove" || command.operation === "prover-status" || command.operation === "prover-receipt") return Effect.scoped(Effect.gen(function* () {
    let journal: ControllerJournal | undefined;
    const ownedConfig = { ...config, makeJournal: () => journal ??= config.makeJournal() };
    const controller = yield* BoundController.open(ownedConfig, ports);
    if (!journal) throw new ControllerError({ code: "invalid", message: "controller journal was not initialized" });
    if (command.operation === "prove" || command.operation === "prover-receipt") yield* controller.requireIdlePreparation();
    const openedJournal = journal; let owned = true; const ownership = { active: () => owned };
    const work = Effect.promise(async (): Promise<AttendedProverResult> => {
      const provider = ports.prover, lockPath = config.proverLockPath, journal = openedJournal;
      if (!provider || !lockPath) throw new ControllerError({ code: "invalid", message: "attended prover is not configured" });
      if (command.operation === "prover-status" || command.operation === "prover-receipt") {
        const recorded = recordedProofIdentity(journal.entries(), { space: "@" + runnerConfig.space, commitment: command.commitment, kind: command.kind });
        if (!recorded) return { operation: null, dispatch: null, jobId: null, uncertain: false, reason: null,
          receiptClaim: null, receipt: null, receiptUncertain: false, receiptReason: null, receiptIncomplete: false,
          known: false, missing: false, ready: false, jobStatus: null };
        if (command.operation === "prover-receipt") {
          const result = await retrieveProverReceipt(journal, provider, recorded, lockPath, ownership);
          return { ...result.state, known: result.known, missing: result.missing, ready: result.ready, jobStatus: result.jobStatus,
            ...("lookupUnavailable" in result ? { lookupUnavailable: result.lookupUnavailable } : {}) };
        }
        const result = await pollProver(journal, provider, recorded, ownership);
        return { ...result.state, known: result.known, missing: result.missing,
          ...("lookupUnavailable" in result ? { lookupUnavailable: result.lookupUnavailable } : {}), ...("value" in result ? { value: result.value } : {}) };
      }
      const prover = runnerConfig.prover;
      if (!prover) throw new ControllerError({ code: "invalid", message: "attended prover is not configured" });
      let input: Buffer;
      try {
        const information = statSync(command.inputFile);
        if (!information.isFile() || information.size > 16 * 1024 * 1024) throw new ControllerError({ code: "invalid", message: "invalid attended prover input" });
        input = readFileSync(command.inputFile);
        if (input.length > 16 * 1024 * 1024) throw new ControllerError({ code: "invalid", message: "invalid attended prover input" });
      } catch (cause) {
        if (cause instanceof ControllerError) throw cause;
        throw new ControllerError({ code: "invalid", message: "invalid attended prover input" });
      }
      const identity: ProofIdentity = {
        space: "@" + runnerConfig.space, commitment: command.commitment, kind: command.kind,
        inputDigest: createHash("sha256").update(input).digest("hex"), endpoint: prover.endpoint, billing: prover.billing,
        ...(prover.jobIdFormat ? { jobIdFormat: prover.jobIdFormat } : {}),
      };
      return submitProof(journal, provider, identity, input, lockPath, ownership);
    });
    return yield* Effect.ensuring(work, Effect.sync(() => { owned = false; }));
  }));
  return Effect.scoped(Effect.gen(function* () {
    const controller = yield* BoundController.open(config, ports);
    const batch = yield* controller.batch(command.bid);
    yield* checked("validate attended runner batch", () => validateAttendedBatch(batch, command, runnerConfig));
    if (command.operation === "issue") return yield* controller.issue(command.bid, command.feeRate);
    if (command.operation === "resume") return yield* controller.resume(command.bid);
    const verified = yield* controller.verifyCertificates(command.bid);
    return { bid: command.bid, members: Object.fromEntries(Object.entries(verified)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([oid, result]) => [oid, { handle: result.handle, verified: result.ok, delivered: result.stored }])) };
  }));
}
