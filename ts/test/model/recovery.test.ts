import { test } from "node:test";
import assert from "node:assert/strict";
import { RecoveryModel, installationOutcome, recoveryObservationPlan, observePrepared, provingAction, type PreparedObservation } from "../../model/recovery.ts";

test("O78: journal-only recovery pauses admission and treats an invoice without durable detection as unknown", () => {
  const model = new RecoveryModel([
    { state: "requested", invoice: false, detection: "none", certificate: false, receipt: null, reserve: 0, incident: false },
    { state: "quoted", invoice: true, detection: "none", certificate: false, receipt: null, reserve: 0, incident: false },
    { state: "quoted", invoice: true, detection: "detected", certificate: false, receipt: null, reserve: 0, incident: false } ]);
  model.prepare(); assert.equal(model.paused,true); assert.deepEqual(model.orders.map(o => o.detection),["none","unknown","detected"]);
  const before = model.snapshot(); model.observe(1,false); model.prepare(); assert.equal(model.snapshot(),before);
  model.observe(1,true); assert.equal(model.orders[1]!.detection,"detected"); assert.equal(model.controllerRequired,true);
});
test("O88: complete matching recovery evidence permits startup while sales and original delivery stay unchanged",()=>{
  const model=new RecoveryModel([{state:"fulfilled",invoice:true,detection:"detected",certificate:false,receipt:"first",reserve:1000,incident:true}]);
  model.prepare();model.complete(true,true,true,true);assert.equal(model.canStart,false);model.finalize(true);
  assert.equal(model.canStart,true);assert.equal(model.paused,true);assert.equal(model.orders[0]!.receipt,"first");assert.equal(model.orders[0]!.reserve,1000);
});
test("O90: partial completion or a missing journal never clears the startup latch",()=>{
  const model=new RecoveryModel([]);model.prepare();assert.throws(()=>model.complete(false,true,true,true));
  model.complete(true,true,true,false);assert.throws(()=>model.finalize(true));assert.equal(model.canStart,false);
  model.complete(true,true,true,true);assert.throws(()=>model.finalize(false));assert.equal(model.canStart,false);
  model.finalize(true);assert.equal(model.canStart,true);
});
test("O82: restore withholds certificates without undoing fulfillment, cancellation, receipt or price reserve", () => {
  const model = new RecoveryModel([
    { state: "ready", invoice: true, detection: "detected", certificate: true, receipt: null, reserve: 1000, incident: false },
    { state: "fulfilled", invoice: true, detection: "detected", certificate: true, receipt: "first", reserve: 1000, incident: false },
    { state: "cancelled", invoice: true, detection: "detected", certificate: false, receipt: null, reserve: 0, incident: false } ]);
  model.prepare(); const before=model.snapshot(); model.prepare(); assert.equal(model.snapshot(),before);
  assert.deepEqual(model.orders.map(o=>o.state),["issuing","fulfilled","cancelled"]);
  assert.deepEqual(model.orders.map(o=>o.reserve),[1000,1000,0]); assert.equal(model.orders[1]!.receipt,"first");
  assert.equal(model.orders[1]!.incident,true); assert(model.orders.every(o=>!o.certificate));
});

test("O206: only replacement may restore a paused service for exactly the acknowledged mined orders", () => {
  const row = { entry: "e", orders: ["a","b"], issuing: true, incident: false, mined: true,
    acceptedRoot: true, sameTransaction: true, sameBinding: true };
  const facts = { paused: true, acknowledged: true, sameTip: true, reviewPreserved: true, controllerReady: true,
    exactProof: true, observed: [row], blockers: [{kind:"armed_entry",id:"e"},
      {kind:"issuing_order",id:"a"}, {kind:"issuing_order",id:"b"}] };
  assert.equal(installationOutcome("replacement", facts), "issuance-pending");
  assert.equal(installationOutcome("update", facts), "refuse");
  assert.equal(installationOutcome("update", { ...facts, blockers: [], observed: [] }), "paused");
  for (const key of ["paused", "acknowledged", "sameTip", "reviewPreserved", "controllerReady", "exactProof"])
    assert.equal(installationOutcome("replacement", { ...facts, [key]: false }), "refuse");
  for (const change of [{ mined:false }, { acceptedRoot:false }, { sameBinding:false }, { sameTransaction:false },
    { incident:true }, { issuing:false }, { orders:["a","c"] }, { entry:"other" }])
    assert.equal(installationOutcome("replacement", { ...facts, observed: [{ ...row, ...change }] }), "refuse");
  for (const kind of ["issuance_entry","active_hold","uncertain_refund_send","unknown","armed_entry","issuing_order"])
    assert.equal(installationOutcome("replacement", { ...facts, blockers: [...facts.blockers, {kind,id:"e"}] }), "refuse");
  assert.equal(installationOutcome("replacement", { ...facts, blockers: facts.blockers.slice(1) }), "refuse");
});

test("O207: a missing later binding withholds the complete observation plan", () => {
  const prior = { stage:"committed" as const, key:"entry", binding:"old" };
  const entries = [{ key:"entry", binding:"old", state:"armed" as const }];
  assert.deepEqual(recoveryObservationPlan([prior, {stage:"selection", key:null, binding:"new"}], entries), ["entry"]);
  for (const key of [null, "missing", "entry"]) {
    const later = { stage:"committed" as const, key, binding:"new" };
    assert.throws(() => recoveryObservationPlan([prior, later], entries), /incomplete/);
    assert.throws(() => recoveryObservationPlan([later, prior], entries), /incomplete/);
  }
  assert.throws(() => recoveryObservationPlan([prior, prior], entries), /ambiguous/);
});

test("O208: any unverified open entry blocks the entire observation plan", () => {
  const batches = ["old", "new"].map(key => ({ key, binding: key, stage: "committed" as const }));
  const prior = { key: "old", binding: "old", state: "armed" as const };
  const next = { key: "new", binding: "new", state: "unarmed" as const,
    sendIntent: false, attempted: false, treeMatches: true };
  assert.deepEqual(recoveryObservationPlan(batches, [prior, next]), ["old", "new"]);
  for (const change of [{ sendIntent: true }, { attempted: true }, { treeMatches: false }]) {
    const invalid = { ...next, ...change };
    for (const entries of [[prior, invalid], [invalid, prior]])
      assert.throws(() => recoveryObservationPlan(batches, entries), /unverified open entry/);
  }
});

const prepared: PreparedObservation = { phase:"checkpointed", key:null, snapshot:"matching", fenced:true,
  stableUnsentHistory:true, bindingsMatch:true, members:["converted","cancelled"], memberIncident:false, competingWork:false,
  entry:"absent", acceptedPrior:true, rootObserved:false, delegateSpent:false, delegateInUtxoSet:true, delegateMempoolSpend:"none",
  nativeMatches:true, receiptsVerified:true,
  journalsCurrent:true, storeAcknowledged:true };

test("O209: observing a coordinated preparation keeps its phase and key without send permission", () => {
  for (const phase of ["proved", "checkpointed"] as const) for (const key of phase === "proved" ? [null] : [null, "retained"]) {
    const result = observePrepared({ ...prepared, phase, key });
    assert.deepEqual(result, { phase, key, paused:true, quarantined:false, maySend:false, entry:"absent",
      requiresCheckpoint:phase === "proved" });
  }
});

test("O210: incomplete preparation history or a competing entry keeps the model quarantined", () => {
  const invalid: Partial<PreparedObservation>[] = [
    { phase:"committed_local" }, { phase:"proved", key:"retained" }, { snapshot:"absent" }, { snapshot:"older" },
    { fenced:false }, { stableUnsentHistory:false }, { bindingsMatch:false }, { members:[] }, { members:["other"] },
    { competingWork:true }, { entry:"present" }, { entry:"closed" }, { acceptedPrior:false }, { rootObserved:true },
    { nativeMatches:false }, { receiptsVerified:false }, { journalsCurrent:false }, { storeAcknowledged:false },
  ];
  for (const change of invalid) {
    const result = observePrepared({ ...prepared, ...change });
    assert(result.quarantined && result.paused && !result.maySend);
  }
});

test("O211: prepared recovery requires an explicit unspent delegate in both independent views", () => {
  for (const delegateSpent of [false, true, null]) {
    for (const delegateInUtxoSet of [false, true]) {
      for (const delegateMempoolSpend of ["none", "present", "unavailable"] as const) {
        const result = observePrepared({ ...prepared, delegateSpent, delegateInUtxoSet, delegateMempoolSpend });
        assert.equal(result.quarantined, delegateSpent !== false || !delegateInUtxoSet || delegateMempoolSpend !== "none");
        assert(result.paused && !result.maySend);
      }
    }
  }
  const withChurn = observePrepared({ ...prepared, unrelatedMempoolChurn: true });
  assert.equal(withChurn.quarantined, false);
  assert(withChurn.paused && !withChurn.maySend);
});

test("O212: prepared recovery is ineligible for an update even when the store has no blockers", () => {
  const input = { prepared, paused:true, acknowledged:true, sameTip:true, reviewPreserved:true, controllerReady:true,
    exactProof:true, blockers:[], observed:[] };
  assert.equal(installationOutcome("replacement",input),"prepared-pending");
  assert.equal(installationOutcome("update",input),"refuse");
  for(const key of ["paused","acknowledged","sameTip","reviewPreserved","controllerReady","exactProof"])
    assert.equal(installationOutcome("replacement",{...input,[key]:false}),"refuse");
  for(const kind of ["active_hold","issuance_entry","armed_entry","uncertain_refund_send","unknown"])
    assert.equal(installationOutcome("replacement",{...input,blockers:[{kind,id:"id"}]}),"refuse");
  assert.equal(installationOutcome("replacement",{...input,prepared:{...prepared,snapshot:"older"}}),"refuse");
});

test("O215: a member incident vetoes prepared recovery even after competing work has cleared", () => {
  for (const phase of ["proved", "checkpointed"] as const) {
    const result = observePrepared({ ...prepared, phase, memberIncident:true });
    assert(result.quarantined && result.paused && !result.maySend);
    assert.equal(result.phase, phase);
    assert.equal(result.entry, "absent");
  }
});

const delivered = { entry:"prior", orders:["o1","o2"], issuing:false, incident:true, mined:true,
  acceptedRoot:true, sameTransaction:true, sameBinding:true, restored:{ delivered:["o1","o2"], incidentFreeRemainder:true, reasons:["application_restored"],
    final:true, anchorDepth:144, superseded:false, unverified:true, sameDelivery:true, relayCovered:true, sameEvidence:true } };
const replacement = { paused:true, acknowledged:true, sameTip:true, reviewPreserved:true, controllerReady:true,
  exactProof:true, observed:[delivered], blockers:[{kind:"armed_entry",id:"prior"}] };

test("O216: restored first deliveries permit only paused review with their exact recovery proof", () => {
  assert.equal(installationOutcome("replacement",replacement),"delivery-review");
  assert.equal(installationOutcome("replacement",{...replacement,prepared}),"prepared-pending");
  assert.equal(installationOutcome("update",replacement),"refuse");
  const partial = {...replacement,observed:[{...delivered,restored:{...delivered.restored,delivered:["o1"]}}],
    blockers:[...replacement.blockers,{kind:"issuing_order",id:"o2"}]};
  assert.equal(installationOutcome("replacement",partial),"issuance-pending");
  assert.equal(installationOutcome("replacement",{...partial,prepared}),"refuse");
  assert.equal(installationOutcome("replacement",{...partial,blockers:replacement.blockers}),"refuse");
  const next={entry:"next",orders:["o3"],issuing:true,incident:false,mined:true,acceptedRoot:true,sameTransaction:true,sameBinding:true};
  const mixed={...replacement,observed:[delivered,next],blockers:[...replacement.blockers,
    {kind:"armed_entry",id:"next"},{kind:"issuing_order",id:"o3"}]};
  assert.equal(installationOutcome("replacement",mixed),"issuance-pending");
  assert.equal(installationOutcome("replacement",{...mixed,prepared}),"refuse");
});

test("O217: loss of any delivery or coverage evidence keeps replacement blocked", () => {
  for(const patch of [{ delivered:[] },{ delivered:["o1","o1"] },{ delivered:["o4"] },{ incidentFreeRemainder:false },{ reasons:[] },{ reasons:["superseded"] },
      { reasons:["application_restored","commitment_lost"] },{ final:false },{ anchorDepth:143 },
      { superseded:true },{ unverified:false },{ sameDelivery:false },{ relayCovered:false },{ sameEvidence:false }]) {
    const observed=[{...delivered,restored:{...delivered.restored,...patch}}];
    assert.equal(installationOutcome("replacement",{...replacement,observed}),"refuse");
    assert.equal(installationOutcome("replacement",{...replacement,observed,prepared}),"refuse");
  }
  for (const change of [{incident:false},{issuing:true},{mined:false},{acceptedRoot:false},{sameBinding:false},{sameTransaction:false}])
    assert.equal(installationOutcome("replacement",{...replacement,observed:[{...delivered,...change}]}),"refuse");
  for (const blockers of [[],[...replacement.blockers,...replacement.blockers],[{kind:"armed_entry",id:"foreign"}]])
    assert.equal(installationOutcome("replacement",{...replacement,blockers}),"refuse");
});

test("O221: each new proof job requires its own acknowledged request and prior receipts", () => {
  const first = { request:"step", prefix:"before step", completed:[] };
  const next = { request:"fold", prefix:"step fulfilled", completed:["verified step"] };
  for (const request of [first, next]) {
    assert.equal(provingAction(request,"new"),"snapshot");
    assert.equal(provingAction(request,"new",request),"refuse");
    assert.equal(provingAction(request,"new",request,true),"dispatch");
    assert.equal(provingAction(request,"accepted"),"poll");
    assert.equal(provingAction(request,"saved"),"verify");
    assert.equal(provingAction(request,"uncertain",request,true),"refuse");
  }
  for (const mismatch of [first, {...next, request:"changed"}, {...next, prefix:"foreign"},
      {...next, completed:[]}, {...next, completed:["different"]}])
    assert.equal(provingAction(next,"new",mismatch,true),"refuse");
});

const pendingStep: PreparedObservation = { ...prepared, phase: "committed_local", key: null,
  proof: { index:1, next:"step", applied:[], history:"accepted", snapshotBeforeDispatch:true, matchesJournal:true,
    matchesNative:true, nativeOwnsJob:false, exactInput:true, digestBound:true, savedReceiptValid:true } };

test("O222: observing a pending step or fold keeps its existing job and grants no send authority", () => {
  for (const history of ["unsubmitted", "accepted", "saved"] as const) {
    for (const next of ["step", "fold"] as const) {
      const result = observePrepared({ ...pendingStep, proof:{ ...pendingStep.proof!, history, next,
        index: next === "step" ? 1 : 2, applied:next === "step" ? [] : ["step"] } });
      assert.deepEqual(result, { phase:"committed_local", key:null, paused:true, quarantined:false,
        maySend:false, entry:"absent", requiresCheckpoint:true });
    }
  }
});

test("O223: uncertain or rewound proof state keeps replacement quarantined", () => {
  const invalid: Partial<NonNullable<PreparedObservation["proof"]>>[] = [
    {index:0}, {next:"fold"}, {applied:["step"]}, {history:"uncertain"}, {history:"read-started"},
    {history:"fulfill-started"}, {history:"fulfilled"}, {history:"saved",savedReceiptValid:false},
    {snapshotBeforeDispatch:false}, {matchesJournal:false}, {matchesNative:false}, {nativeOwnsJob:true},
    {exactInput:false}, {digestBound:false},
  ];
  for (const change of invalid)
    assert(observePrepared({ ...pendingStep, proof:{ ...pendingStep.proof!, ...change } }).quarantined);
  for (const change of [{key:"premature"}, {phase:"proved"}, {snapshot:"older"}, {fenced:false}, {memberIncident:true}] as const)
    assert(observePrepared({ ...pendingStep,...change }).quarantined);
});

test("O224: only the single attested waiting job permits paused completion, including after delivery", () => {
  const input = { ...replacement, prepared:pendingStep, controllerReady:false, onlyProvingPending:true };
  assert.equal(installationOutcome("replacement",input),"proving-pending");
  assert.equal(installationOutcome("update",input),"refuse");
  for (const change of [{controllerReady:true}, {onlyProvingPending:false}, {exactProof:false}, {paused:false},
      {acknowledged:false}, {sameTip:false}, {reviewPreserved:false}, {blockers:[]}, {observed:[]}])
    assert.equal(installationOutcome("replacement",{ ...input,...change }),"refuse");
});
