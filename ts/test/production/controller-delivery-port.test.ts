import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { SalesStore } from "../../src/application/store.ts";
import { controllerFixture } from "./reconciliation-fixture.ts";
import { sale, sends, publications } from "./pilot-sale-fixture.ts";

test("O17: payment loss after a lost entry reply closes and rebuilds before sending the paid successor", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    w.proxy.control.after = true;
    await assert.rejects(w.confirm("issue"), /unavailable/);
    assert.equal((await Effect.runPromise(w.store.inspectionOrder("o2"))).status, "issuing");
    w.f.node.outputs[1]!.confirmations = 2;
    await w.step("issue");
    assert.equal(w.batch().state, "rebuilt");
    assert.deepEqual(w.batch("b2").members, ["o1"]);
    assert.equal(w.proxy.control.closes, 1);
    assert.equal(readFileSync(join(w.f.root, "rollback.log"), "utf8"), "@space\n");
    const order = await Effect.runPromise(w.store.inspectionOrder("o2"));
    assert.equal(order.status, "converted"); assert.equal(order.price_reserve, 10_000);
    assert.equal((await Effect.runPromise(w.store.registry.entry("o2"))).batch_entry, false);
    assert.equal(sends(w), 0);
    await assert.rejects(Effect.runPromise(Effect.scoped(SalesStore.reconcileRecovery(w.f.config, w.f.adapters,
      controllerFixture().controller))), /store busy|another process owns/);
    await w.confirm("continue", "b2");
    assert.equal((await w.confirm("issue", "b2")).state, "broadcast");
    assert.equal(sends(w), 1);
  });
});

test("O34: fresh observations track mining, coverage loss and reorg while orders stay locked", async (t) => {
  await sale(t, async w => {
    await w.prepare(); await w.confirm("issue");
    w.f.node.tip = 200;
    for (const [height, rootHeight, anchor, phase] of [[51,51,200,"mined"],[50,50,193,"final"],
      [50,null,200,"mined"],[50,50,194,"final"],[null,null,null,"broadcast"]] as const) {
      Object.assign(w.facts, { height, rootHeight, anchor });
      assert.equal((await w.step("watch")).phase, phase);
      assert.equal(sends(w), 1);
    }
    const last = await w.step("watch");
    assert.equal(last.alerts.filter((a: {kind: string}) => a.kind === "finality_lost").length, 2);
    for (const token of w.tokens) assert.equal((await Effect.runPromise(w.store.order(token))).status, "issuing");
  });
});

test("O35: observation reply loss and exit after acknowledgment converge in a new process", async (t) => {
  for (const fault of ["before", "after", "observation"]) await sale(t, async w => {
    await w.prepare(); await w.confirm("issue");
    const txid = w.batch().txid;
    if (fault === "observation") assert.equal((await w.step("watch", "b1", fault)).stopped, true);
    else {
      w.proxy.control[fault === "after" ? "afterPath" : "beforePath"] = "/operator/commitments";
      await assert.rejects(w.step("watch"), /unavailable/);
    }
    assert.equal((await w.step("watch")).phase, "final");
    assert.equal((await w.step("watch")).phase, "final");
    assert.equal(w.batch().txid, txid); assert.equal(sends(w), 1);
  });
});

type Verdict = { exitCode: number; verified: unknown; zones: Record<string, unknown>[] };
function changedVerdict(value: unknown, fault: string, laterHeight = 55) {
  const verdict = structuredClone(value) as Verdict;
  if (fault === "later") Object.assign(verdict.zones[1]!, { commitment_height: laterHeight, commitment_root: "c".repeat(64) });
  if (fault === "recipient") verdict.zones[0]!.script_pubkey = "5120" + "4".repeat(64);
  if (fault === "dependent") verdict.zones[0]!.sovereignty = "dependent";
  if (fault === "exit") verdict.exitCode = 1;
  if (fault === "malformed") verdict.verified = "yes";
  return verdict;
}

test("O44: certificate reply loss, process death and a covered later root recover both downloads", async (t) => {
  for (const fault of ["before", "after", "certificate", "later"]) await sale(t, async w => {
    await w.prepare(); await w.confirm("issue");
    if (fault === "later") {
      w.facts.transform = (path, value) => path === "/certificates/verify" ? changedVerdict(value, fault) :
        path.endsWith("/roots/" + "c".repeat(64)) ? { root: "c".repeat(64), height: 55 } : value;
    } else if (fault === "certificate") assert.equal((await w.confirm("certify", "b1", fault)).stopped, true);
    else {
      w.proxy.control[fault === "after" ? "afterPath" : "beforePath"] = "/operator/certificates";
      await assert.rejects(w.confirm("certify"), /unavailable/);
    }
    const result = await w.confirm("certify");
    assert.deepEqual(Object.keys(result.certificates).sort(), ["o1", "o2"]);
    for (const member of Object.values(result.certificates) as {ok: boolean; stored: boolean}[]) {
      assert.equal(member.ok, true); assert.equal(member.stored, true);
    }
    for (const token of w.tokens) {
      assert.equal((await Effect.runPromise(w.store.order(token))).status, "ready");
      assert((await Effect.runPromise(w.store.certificate(token))).length > 0);
    }
    assert.equal(sends(w), 1);
  });
});

test("O45: changed chain, wrong recipient, dependent status and bad verifiers withhold both downloads", async (t) => {
  for (const fault of ["chain", "recipient", "dependent", "exit", "malformed"]) await sale(t, async w => {
    await w.prepare(); await w.confirm("issue");
    w.facts.transform = (path, value) => {
      if (path !== "/certificates/verify") return value;
      if (fault === "chain") w.f.node.tip++;
      return changedVerdict(value, fault);
    };
    if (fault === "recipient") {
      const { certificates } = await w.confirm("certify");
      assert.deepEqual(Object.keys(certificates).sort(), ["o1", "o2"]);
      for (const result of Object.values(certificates) as {ok: boolean; stored: boolean}[]) {
        assert.equal(result.ok, false); assert.equal(result.stored, false);
      }
    } else await assert.rejects(w.confirm("certify"), /chain changed|certificate verification failed|verifier/);
    for (const token of w.tokens) assert.equal((await Effect.runPromise(w.store.order(token))).certificate_available, false);
    assert.equal(w.proxy.control.certificates, 0); assert.equal(sends(w), 1);
  });
});

test("O53: fulfillment recovers across lost replies and crashes with one send and one publication", async (t) => {
  for (const fault of ["before", "after", "fulfillment", "delivered"]) await sale(t, async w => {
    await w.prepare(); await w.confirm("issue"); await w.confirm("certify"); await w.confirm("publish");
    const fulfill = (id: string, stop?: string) => w.cli(["fulfill", "b1", id, "--confirm", id], stop);
    if (fault === "before" || fault === "after") {
      w.proxy.control[fault === "after" ? "afterPath" : "beforePath"] = "/operator/fulfillments";
      await assert.rejects(fulfill("o1"), /unavailable/);
    } else assert.equal((await fulfill("o1", fault)).stopped, true);
    await w.confirm("publish");
    for (const [i, token] of w.tokens.entries()) {
      assert.equal((await fulfill("o" + (i+1))).delivery.confirmed, true);
      assert.equal((await Effect.runPromise(w.store.order(token))).status, "fulfilled");
    }
    assert.deepEqual((await w.confirm("publish")).outstanding, []);
    assert.equal(sends(w), 1); assert.equal(publications(w), 1);
  });
});

test("O54: temporary publication and invalid evidence withhold fulfillment and an immature later root waits", async (t) => {
  for (const fault of ["temporary", "later", "absent-root", "height-mismatch", "recipient", "dependent", "exit", "malformed", "chain"]) await sale(t, async w => {
    await w.prepare(); await w.confirm("issue"); await w.confirm("certify");
    w.facts.transform = (path, value) => {
      if (fault === "temporary" && path.includes("/handles/") && value) return { ...Object(value), publish_status: "temp" };
      if (["later", "height-mismatch"].includes(fault) && path.endsWith("/roots/" + "c".repeat(64)))
        return { root: "c".repeat(64), height: fault === "later" ? 61 : 60 };
      if (!path.startsWith("/relay/lookups/")) return value;
      if (fault === "chain") w.f.node.tip++;
      return changedVerdict(value, ["absent-root", "height-mismatch"].includes(fault) ? "later" : fault, 61);
    };
    await w.confirm("publish");
    const attempt = w.cli(["fulfill", "b1", "o1", "--confirm", "o1"]);
    if (fault === "later") {
      const { delivery } = await attempt;
      assert.equal(delivery.confirmed, false); assert.equal(delivery.waiting, true);
    }
    else if (fault === "chain") await assert.rejects(attempt, /chain changed/);
    else assert.equal((await attempt).delivery.confirmed, false);
    for (const token of w.tokens) assert.equal((await Effect.runPromise(w.store.order(token))).status, "ready");
    assert.equal(w.proxy.control.fulfillments, 0); assert.equal(sends(w), 1);
  });
});

test("L9: later relay evidence waits for depth, coverage and sovereignty before one fulfillment", async (t) => {
  await sale(t, async w => {
    await w.prepare(); await w.confirm("issue"); await w.confirm("certify"); await w.confirm("publish");
    let sovereignty = "pending";
    const root = "c".repeat(64);
    w.facts.transform = (path, value) => {
      if (path.endsWith("/roots/" + root)) return { root, height: 61 };
      if (!path.startsWith("/relay/lookups/")) return value;
      const verdict = changedVerdict(value, "later", 61);
      verdict.zones[0]!.sovereignty = sovereignty;
      return verdict;
    };
    const confirm = () => w.cli(["fulfill", "b1", "o1", "--confirm", "o1"]);
    for (const [height, anchor] of [[210, 205], [211, 199], [211, 205]] as const) {
      w.f.node.tip = height; w.facts.anchor = anchor;
      const { delivery } = await confirm();
      assert.equal(delivery.confirmed, false); assert.equal(delivery.waiting, true);
      assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "ready");
      assert.equal(w.proxy.control.fulfillments, 0);
    }
    sovereignty = "sovereign";
    assert.equal((await confirm()).delivery.confirmed, true);
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "fulfilled");
    assert.equal((await Effect.runPromise(w.store.operatorStatus())).paused, false);
    assert.equal(w.proxy.control.fulfillments, 1); assert.equal(publications(w), 1); assert.equal(sends(w), 1);
  });
});

test("L6: final depth without 144 anchor blocks withholds readiness and publication without pausing", async (t) => {
  await sale(t, async w => {
    await w.prepare(); await w.confirm("issue"); w.facts.anchor = 188;
    await assert.rejects(w.confirm("certify"), /covered|anchor/);
    assert.equal(w.batch().state, "final");
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "issuing");
    assert.equal((await Effect.runPromise(w.store.operatorStatus())).paused, false);
    const status = await w.step("watch");
    assert(!status.alerts.some((a: {kind: string}) => ["recovery_paused", "certificate_failed"].includes(a.kind)));
    await w.confirm("publish").catch(err => assert.match(String(err), /covered|ready|verified|certificate/));
    assert.equal(publications(w), 0);
    assert.equal((await w.cli(["fulfill","b1","o1","--confirm","o1"])).delivery.confirmed, false);
    w.facts.anchor = 194;
    assert.equal((await w.confirm("certify")).certificates.o1.stored, true);
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "ready");
    assert.equal(sends(w), 1);
  });
});

test("O10: the shipped issue command needs both live journals before one send", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    const before = await Effect.runPromise(w.store.inspectionOrder("o1"));
    assert.equal(before.status, "converted"); assert.equal(before.name, "n0@space");
    w.proxy.control.after = true;
    await assert.rejects(w.confirm("issue"), /unavailable/);
    const opened = w.batch();
    assert(opened.entry_key);
    assert.equal((await Effect.runPromise(w.store.inspectionOrder("o1"))).journaled_status, "issuing");
    const marker = join(w.config.controller.journalDirectory, "controller.down");
    writeFileSync(marker, "");
    await assert.rejects(w.confirm("issue"), /journal|unavailable/);
    unlinkSync(marker);
    assert.equal(w.batch().attempted, 0); assert.equal(sends(w), 0);
    w.f.journal.down = true;
    try {
      await assert.rejects(w.confirm("issue"), /journal|unavailable|acknowledged/);
      assert.equal(w.batch().attempted, 0); assert.equal(sends(w), 0);
    } finally { w.f.journal.down = false; }
    assert.equal((await w.confirm("issue")).attempted, 1);
    assert.equal(w.batch().entry_key, opened.entry_key); assert.equal(sends(w), 1);
  });
});
