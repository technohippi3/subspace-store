import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { FileControllerJournal, RemoteControllerJournal, type ControllerJournal } from "../../src/controller/journal.ts";
import { inspectProver, pollProver, recoveredProverReceipt, retrieveProverReceipt, submitProof, type ProofIdentity } from "../../src/controller/prover.ts";
import type { Json } from "../../src/storage/codec.ts";
import { boundedResponseBody } from "../../src/controller/http.ts";
import { maximumReceiptBytes } from "../../src/controller/prover.ts";

const [mode, root, origin, proofKind] = process.argv.slice(2);
if (!mode || !root || !origin || proofKind && !["step", "fold"].includes(proofKind)) throw Error("usage: prover-submission-process mode root origin [step|fold]");
const input = Buffer.from(mode === "changed-input" ? "changed fixture proof input" : "fixture proof input"), identity: ProofIdentity = {
  space: "@space", commitment: "b".repeat(64), kind: proofKind === "fold" ? "fold" : "step", inputDigest: createHash("sha256").update(input).digest("hex"),
  endpoint: origin, billing: { priceSats: 0, fixture: true },
};
const provider = {
  async submit(bytes: Buffer) {
    if (mode === "stop-before-prove") process.exit(7);
    const response = await fetch(new URL("/prove", origin), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: bytes });
    if (response.status !== 202) throw Error("prover submission was not accepted");
    const value = await response.json() as { job_id?: unknown };
    if (typeof value.job_id !== "string") throw Error("prover acceptance had no job id");
    return value.job_id;
  },
  async job(jobId: string) {
    const response = await fetch(new URL(`/jobs/${jobId}`, origin));
    if (response.status === 404) return null;
    if (response.status !== 200) throw Error("job lookup unavailable");
    return response.json();
  },
  async receipt(jobId: string) {
    if (mode === "stop-before-receipt") process.exit(8);
    const response = await fetch(new URL(`/jobs/${jobId}/receipt`, origin));
    if (response.status === 404) return null;
    if (response.status !== 200) throw Error("prover receipt lookup unavailable");
    if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/octet-stream")) throw Error("invalid prover receipt response");
    return boundedResponseBody(response, maximumReceiptBytes);
  },
};

function remoteJournal(directory: string) {
  const storage = join(directory, "remote-objects"); mkdirSync(storage, { recursive: true });
  const readObjects = () => readdirSync(storage).filter(name => /^[0-9]+\.json$/.test(name)).sort().map(name =>
    JSON.parse(readFileSync(join(storage, name), "utf8")) as { sequence: number; sha256: string; data: string });
  const request = <T,>(request: Record<string, unknown>): T => {
    if (request.op === "prover-blob-put") {
      const bytes = Buffer.from(String(request.data), "base64");
      const hash = createHash("sha256").update(bytes).digest("hex");
      writeFileSync(join(storage, hash + ".blob"), bytes, { mode: 0o600 });
      return { sha256: hash } as T;
    }
    if (request.op === "prover-blob-get") {
      const bytes = readFileSync(join(storage, String(request.sha256) + ".blob"));
      return { sha256: request.sha256, data: bytes.toString("base64") } as T;
    }
    if (request.op === "journal-append") {
      const raw = Buffer.from(String(request.data), "base64");
      if (raw.length > 1024 * 1024 || raw.toString("base64") !== request.data) throw Error("invalid-request");
      if (createHash("sha256").update(raw).digest("hex") !== request.sha256) throw Error("digest-mismatch");
      writeFileSync(join(storage, `${String(request.sequence).padStart(16, "0")}.json`),
        JSON.stringify({ sequence: request.sequence, sha256: request.sha256, data: request.data }), { mode: 0o600 });
      return { sequence: request.sequence, sha256: request.sha256 } as T;
    }
    if (request.op === "journal-read") {
      const objects = readObjects(), after = Number(request.after), limit = Number(request.limit), entries = [];
      let bytes = 0;
      for (const object of objects.slice(after, after + limit)) {
        const size = Buffer.from(object.data, "base64").length;
        if (entries.length && bytes + size > 16 * 1024 * 1024) break;
        bytes += size; entries.push(object);
      }
      return { head: objects.length, entries } as T;
    }
    throw Error("invalid-request");
  };
  class Journal extends RemoteControllerJournal {
    override appendEvents(events: readonly { kind: string; data: Readonly<Record<string, Json>> }[]): void {
      if (mode !== "remote-stop-before-completion") return super.appendEvents(events);
      for (const event of events) {
        super.appendEvents([event]);
        if (event.kind === "prover_receipt_blobs") process.exit(14);
      }
    }
  }
  return new Journal({ request });
}

mkdirSync(join(root, "prover-journal"), { recursive: true });
class Journal extends FileControllerJournal {
  private outcome = false; private slowed = false;
  override appendEvent(kind: string, data: Readonly<Record<string, Json>>) {
    this.outcome = mode === "race-submit" && ["prover_acceptance", "prover_uncertain"].includes(kind);
    try { super.appendEvent(kind, data); } finally { this.outcome = false; }
  }
  override entries() {
    const entries = super.entries();
    if (mode === "lose-acceptance-ack" && entries.some(event => event.kind === "prover_acceptance"))
      throw Error("simulated lost prover acceptance acknowledgment");
    if (mode === "lose-receipt-ack" && entries.some(event => event.kind === "prover_receipt"))
      throw Error("simulated lost prover receipt acknowledgment");
    if (this.outcome && !this.slowed) {
      this.slowed = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
    return entries;
  }
}
const directory = join(root, "prover-journal"), journal: ControllerJournal = mode.startsWith("remote-") ? remoteJournal(directory) : new Journal(directory, "prover", mode === "limited-receipt" ? 4096 : undefined);
const result = mode === "submit" || mode === "remote-submit" || mode === "race-submit" || mode === "stop-before-prove" || mode === "lose-acceptance-ack" || mode === "changed-input" ?
  await submitProof(journal, provider, identity, input, join(directory, "prover.lock")) :
  mode === "receipt" || mode === "limited-receipt" || mode === "race-receipt" || mode === "stop-before-receipt" || mode === "lose-receipt-ack" || mode === "remote-receipt" || mode === "remote-stop-before-completion" ?
    await retrieveProverReceipt(journal, provider, identity, join(directory, "prover.lock")) :
  mode === "poll" ? await pollProver(journal, provider, identity) :
  mode === "remote-receipt-digest" ? (() => {
    const value = recoveredProverReceipt(journal.entries(), identity, journal.receiptBlobs);
    return { state: inspectProver(journal, identity), digest: value && createHash("sha256").update(value).digest("hex"), bytes: value?.length ?? 0 };
  })() : inspectProver(journal, identity);
console.log(JSON.stringify(result));
