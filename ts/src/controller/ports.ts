import type { Effect } from "effect";
import type { ControllerError } from "./errors.ts";
import type { Batch } from "./records.ts";
import type { OrderStatus } from "../order.ts";
import type { PreparationPorts } from "./preparation-ports.ts";
import type { Json } from "../storage/codec.ts";
import type { ProverProvider } from "./prover.ts";

export type Result<A> = Effect.Effect<A, ControllerError>;
export interface EntryReceipt {
  readonly found: true; readonly entry: string; readonly root: string; readonly oids: readonly string[];
  readonly phase: "open" | "closed" | "armed"; readonly delegate: string | null;
  readonly acknowledged: boolean; readonly batchable: boolean;
}
export type Lookup = EntryReceipt | { readonly found: false };
export interface ArmReceipt extends EntryReceipt { readonly granted: boolean }
export interface OrderBinding { readonly oid: string; readonly name: string; readonly recipient_spk: string; readonly status: OrderStatus }
export interface OrderJournalEvidence {
  readonly acknowledged: boolean; readonly status: OrderStatus;
  readonly certificateValid: boolean; readonly certificateRevision: number | null;
  readonly commitmentRevision: number | null; readonly certificateAcknowledged: boolean;
}
export interface CertificateMemberEvidence {
  readonly oid: string; readonly status: OrderStatus;
  readonly certificateValid: boolean; readonly certificateAcknowledged: boolean;
}
export interface CertificateEvidence {
  readonly entry: string; readonly revision: number; readonly acknowledged: boolean;
  readonly members: readonly CertificateMemberEvidence[];
}
export interface CommitmentObservationFacts {
  readonly txid: string; readonly tipHeight: number; readonly tipHash: string;
  readonly minedHeight: number | null; readonly rootHeight: number | null; readonly anchorHeight: number | null;
}
export interface CommitmentObservationSummary extends CommitmentObservationFacts {
  readonly phase: "broadcast" | "mined" | "final"; readonly depth: number | null; readonly covered: boolean;
}
export interface CommitmentReceipt {
  readonly entry: string; readonly root: string; readonly oids: readonly string[]; readonly delegate: string;
  readonly revision: number; readonly observation: CommitmentObservationSummary | null; readonly acknowledged: boolean;
}
export interface SupersessionProofInput {
  readonly revision: number; readonly txid: string; readonly originalRaw: string;
  readonly conflictTxid: string; readonly blockHash: string; readonly height: number;
  readonly tipHeight: number; readonly tipHash: string;
}
export interface SupersessionExposedProof {
  readonly version: 1; readonly entry: string; readonly revision: number;
  readonly txid: string; readonly conflictTxid: string; readonly blockHash: string;
  readonly height: number; readonly tipHeight: number; readonly tipHash: string;
  readonly active: boolean;
}
export interface SupersessionReceipt {
  readonly entry: string; readonly proof: SupersessionExposedProof | null;
  readonly conflicted: boolean; readonly acknowledged: boolean;
}
export interface RegistryPort {
  readonly boundEntries: boolean;
  /** Observe once, then check every current member using the requested status. */
  readonly failing: (batch: Batch, issuing: boolean) => Result<readonly string[]>;
  readonly lookup: (batch: Batch) => Result<Lookup>;
  readonly enter: (batch: Batch) => Result<EntryReceipt>;
  readonly arm: (batch: Batch) => Result<ArmReceipt>;
  readonly close: (batch: Batch) => Result<EntryReceipt>;
  readonly order: (batch: Batch, oid: string) => Result<OrderBinding>;
  readonly journalOk?: (batch: Batch, oid: string) => Result<OrderJournalEvidence>;
  readonly certificateEvidence?: (batch: Batch) => Result<CertificateEvidence>;
  readonly commitmentStatus?: (batch: Batch) => Result<CommitmentReceipt>;
  readonly acceptCertificate?: (batch: Batch, revision: number, oid: string, certificateRoot: string, certificateHeight: number, message: Uint8Array) => Result<CertificateAcceptanceReceipt>;
  readonly deliveryStatus?: (batch: Batch, oid: string) => Result<DeliveryStatusReceipt>;
  readonly fulfillOrder?: (batch: Batch, revision: number, oid: string, certificateHash: string, relayRoot: string, relayHeight: number, proofHash: string) => Result<FulfillmentReceipt>;
  readonly reportCommitment?: (batch: Batch, expectedRevision: number, observation: CommitmentObservationFacts) => Result<CommitmentReceipt>;
  readonly supersessionStatus?: (batch: Batch) => Result<SupersessionReceipt>;
  readonly acceptSupersession?: (batch: Batch, proof: SupersessionProofInput) => Result<SupersessionReceipt>;
}
export interface BroadcastAnswer { readonly body: string; readonly status: number }
export interface CapturedTransaction {
  readonly txid: string; readonly raw: string; readonly ancestors: readonly (readonly [string, string])[];
}
export interface MempoolSpendReadback {
  readonly txid: string; readonly location: "mempool" | "mempool_spend_without_root";
}
export interface WalletSpendReadback {
  readonly txid: string; readonly blockHeight: number | null; readonly rootSeen: boolean; readonly events: Json;
}
/** Normalized positive-evidence lookup for an uncertain commitment broadcast.
 * Native/chain adapters own upstream shapes; absence here is never proof of no send. */
export interface PostsendReadbackPorts {
  readonly onchainCommitment: (space: string, root: string) => Result<Json>;
  readonly liveDelegate: (space: string) => Result<Json>;
  readonly mempoolSpendWithRoot: (delegate: string, root: string) => Result<MempoolSpendReadback | null>;
  readonly walletSpendWithRoot: (delegate: string, root: string) => Result<readonly WalletSpendReadback[]>;
  readonly commitStatus: (space: string) => Result<Json>;
}
/** Native/chain adapters must bind captured bytes and ancestors to their txids.
 * This slice composes those ports; it provides no wallet or native RPC setup. */
export interface CommitmentChainPorts {
  readonly coreTip: () => Result<{ readonly height: number; readonly hash: string }>;
  readonly spacedTip: () => Result<{ readonly hash: string }>;
  readonly transactionPosition: (txid: string) => Result<{ readonly height: number; readonly depth: number } | null>;
  readonly commitmentRoot: (space: string, root: string) => Result<{ readonly root: string; readonly height: number } | null>;
  readonly newestRootAnchor: () => Result<number | null>;
}
export interface CertificateZone {
  readonly handle: string; readonly script_pubkey?: string; readonly sovereignty?: string;
  readonly commitment_root?: string; readonly commitment_height?: number;
}
export interface CertificateVerifierResult {
  readonly exitCode: number; readonly verified: unknown; readonly zones?: readonly CertificateZone[]; readonly error?: string;
}
/** Normalized certificate evidence. Production process/subs adapters are a later port;
 * the kernel owns byte bounds, output validation, chain continuity and callback ordering. */
export interface CertificatePorts {
  readonly anchors: () => Result<Json>;
  readonly message: (handle: string) => Result<Uint8Array>;
  readonly verify: (message: Uint8Array, anchors: Json) => Result<CertificateVerifierResult>;
}
export interface CertificateAcceptanceReceipt {
  readonly oid: string; readonly entry: string; readonly revision: number;
  readonly certificateRoot: string; readonly certificateHeight: number;
  readonly hash: string; readonly length: number; readonly acknowledged: boolean;
}
export interface DeliveryStatusReceipt {
  readonly oid: string; readonly entry: string; readonly revision: number;
  readonly certificateHash: string | null; readonly fulfilled: boolean; readonly acknowledged: boolean;
}
export interface FulfillmentReceipt {
  readonly oid: string; readonly entry: string; readonly fulfilled: boolean; readonly acknowledged: boolean;
}
export interface RelayLookupResult {
  readonly exitCode: number; readonly verified: unknown; readonly proofHash: string;
  readonly zones: readonly CertificateZone[];
}
/** Normalized relay delivery evidence. Production relay/libveritas adapters are a later port;
 * the kernel owns publication gating, output validation, chain continuity and callback ordering. */
export interface FulfillmentPorts {
  readonly lookup: (handle: string) => Result<RelayLookupResult>;
}
export interface PublicationStatus {
  readonly publish_status: string | null;
}
/** Normalized publication transport. Production subs adapters are a later port;
 * the kernel owns member/chunk validation, journal ordering and status interpretation. */
export interface PublicationPorts {
  readonly publish: (space: string, labels: readonly string[]) => Result<void>;
  readonly status: (space: string, label: string) => Result<PublicationStatus>;
}
export interface CheckpointSnapshot {
  readonly directory: string; readonly objects: number;
  readonly storeJournal: Json; readonly controllerJournal: Json;
}
/** Coordinated local snapshot boundary. The implementation owns subs stop/start,
 * file copying, SQLite backup consistency, journal positions and manifest checks. */
export interface CheckpointPorts {
  readonly snapshot: (label: string, controllerJournal: Json) => Result<CheckpointSnapshot>;
}
export interface DecodedChainTransaction {
  readonly txid: string;
  readonly blockhash?: string | null;
  readonly vin: readonly { readonly txid: string; readonly vout: number }[];
  readonly vout?: readonly { readonly scriptPubKey?: { readonly hex?: string } }[];
}
export interface SupersessionChainPorts {
  readonly coreTip: () => Result<{ readonly height: number; readonly hash: string }>;
  readonly spacedTip: () => Result<{ readonly hash: string }>;
  readonly decodeRawTransaction: (rawHex: string) => Result<DecodedChainTransaction>;
  readonly getRawTransaction: (txid: string) => Result<DecodedChainTransaction>;
  readonly getBlockHeader: (blockHash: string) => Result<{ readonly height: number; readonly confirmations: number }>;
  readonly getBlockHash: (height: number) => Result<string>;
  readonly onchainCommitment: (space: string, root: string) => Result<Json>;
}
export interface RebroadcastPorts {
  readonly inMempool: (txid: string) => Result<boolean>;
  readonly transactionPosition: (txid: string) => Result<{ readonly height: number; readonly depth: number } | null>;
  readonly sendRawTransaction: (rawHex: string) => Result<string>;
}
export interface ControllerPorts {
  readonly registry: RegistryPort;
  readonly delegate: (space: string) => Result<string>;
  readonly broadcast: (space: string, feeRate: number) => Result<BroadcastAnswer>;
  readonly capture: (batch: Batch) => Result<CapturedTransaction | null>;
  readonly height: () => Result<number>;
  readonly release?: ReleasePorts;
  readonly preparation?: PreparationPorts;
  readonly checkpoint?: CheckpointPorts;
  readonly readback?: PostsendReadbackPorts;
  readonly commitment?: CommitmentChainPorts;
  readonly certificates?: CertificatePorts;
  readonly fulfillment?: FulfillmentPorts;
  readonly publication?: PublicationPorts;
  readonly prover?: ProverProvider;
  readonly attachTxid?: (space: string, txid: string) => Result<Json>;
  readonly supersession?: SupersessionChainPorts;
  readonly rebroadcast?: RebroadcastPorts;
}
export interface NativeHandle {
  readonly script_pubkey: string; readonly commitment_root: string | null; readonly parked: boolean;
}
/** Trusted transport ports only. No process/wallet setup or implicit retries. */
export interface ReleasePorts {
  readonly handle: (space: string, label: string) => Result<NativeHandle>;
  readonly rollback: (space: string) => Result<void>;
  readonly park: (space: string, labels: readonly string[]) => Result<void>;
}
