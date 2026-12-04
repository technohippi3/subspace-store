"""Fresh application/controller/subs paths; the fixture wallets stay live."""
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path

from .procs import relay_enabled, relay_url, subs_bin
from .scenarios import PRICE, SPACE_A


def reconcile(run, buyer, operator, command, restart, runtime_file, runner_file, link, receipt, configure=None, before_resume=None):
    stack = run.stack
    root = Path(__file__).resolve().parents[2]
    scenario = "TypeScript application/controller/subs restore and continued issuance"

    def step(label, got, expected):
        run.report.step(scenario, None, label, got, expected, match=got == expected)
        if got != expected:
            raise AssertionError(label)

    stack.stop_process("registry")
    stack.stop_process("subs")
    stack.subs_dir.rename(stack.subs_dir.with_name("subs-before-recovery"))
    stack.subs_dir.mkdir()
    config = json.loads(runtime_file.read_text())
    config["database"] = str(runtime_file.parent / "recovered.db")
    runtime_file.write_text(json.dumps(config))
    host = json.loads(runner_file.read_text())
    host["store"]["db"] = config["database"]
    old_host = Path(host["controller"]["dir"])
    host["controller"]["dir"] = str(old_host.with_name("runner-recovered"))
    runner_file.write_text(json.dumps(host))

    no_python_bin = stack.dir / "no-python-bin"
    no_python_bin.mkdir(exist_ok=True)
    node_link = no_python_bin / "node"
    if not node_link.exists():
        node_link.symlink_to(shutil.which("node"))
    python_free = {"PATH": str(no_python_bin), "python": shutil.which("python", path=str(no_python_bin)),
                   "python3": shutil.which("python3", path=str(no_python_bin))}
    run.report.meta["recovery_project_path"] = str(no_python_bin)
    run.report.meta["python_free_recovery_environment"] = python_free
    step("project recovery commands run with Python unavailable", python_free,
         {"PATH": str(no_python_bin), "python": None, "python3": None})

    def recovery(mode):
        result = subprocess.run([str(node_link), str(root / "ts/src/main.ts"), mode, str(runtime_file),
                                 *([str(runner_file)] if mode == "reconcile" else [])], cwd=root,
                                capture_output=True, text=True, timeout=600,
                                env={"PATH": str(no_python_bin), "HOME": __import__("os").environ.get("HOME", ""), "SUBSPACE_RECOVERY_DEBUG": "1"})
        with (stack.logs / "typescript-recovery.log").open("a") as log:
            log.write(f"{mode}: exit {result.returncode}\n{result.stdout}{result.stderr}\n")
        if result.returncode != 0:
            raise RuntimeError(f"TypeScript {mode} failed; retained recovery log has details")
        return json.loads(result.stdout)

    restore_started = time.monotonic()
    restored = recovery("restore")
    run.report.meta["journal_replay_seconds"] = round(time.monotonic() - restore_started, 2)
    step("journal-only application restore remains quarantined", {"ready": restored["ready"], "paused": restored["sales_paused"],
         "armed": restored["issuance"]["armed"]}, {"ready": False, "paused": True, "armed": 2 if getattr(run, "lost_broadcast_evidence", None) else 1})
    completed = recovery("reconcile")
    step("known original transaction and restored subs complete recovery", {"ready": completed["ready"], "acknowledged": completed["acknowledged"],
         "paused": completed["sales_paused"]}, {"ready": True, "acknowledged": True, "paused": True})
    pid = stack._pid("subs")
    cmdline = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
    relay = cmdline[cmdline.index(b"--fabric-seed") + 1].decode() if b"--fabric-seed" in cmdline else None
    replacement_subs = {"pid": pid, "executable_sha256": hashlib.sha256(Path(f"/proc/{pid}/exe").read_bytes()).hexdigest(),
                        "relay": relay, "executable": os.readlink(f"/proc/{pid}/exe")}
    run.report.meta["replacement_subs"] = replacement_subs
    expected_subs = dict(replacement_subs)
    expected_subs.update({"executable_sha256": hashlib.sha256(subs_bin().read_bytes()).hexdigest(),
                          "relay": relay_url() if relay_enabled() else None, "executable": str(subs_bin())})
    step("replacement subs uses the patched executable and isolated relay", replacement_subs, expected_subs)
    evidence = getattr(run, "lost_broadcast_evidence", None)
    if evidence:
        rows = [json.loads(line) for line in (run.offhost / "runner" / "controller.jsonl").read_text().splitlines() if line.strip()]
        attachments = [row for row in rows if row.get("kind") == "recovery_attach_txid" and row.get("bid") == evidence["bid"] and row.get("txid") == evidence["txid"]]
        step("adopted lost commitment is attached to restored subs", {"attachments": len(attachments), "txid": evidence["txid"]},
             {"attachments": 1, "txid": evidence["txid"]})
    restart()
    if configure is not None:
        configure()
    status = command("status")
    recovery_state = status.get("application_recovery") or {}
    step("runner adopts the bound acknowledged store completion", {"required": recovery_state.get("required"), "proof": bool(recovery_state.get("proofHash"))},
         {"required": False, "proof": True})
    evidence = getattr(run, "lost_broadcast_evidence", None)
    if evidence:
        controller_db = Path(host["controller"]["dir"]) / "controller.db"
        with sqlite3.connect(controller_db.resolve().as_uri() + "?mode=ro", uri=True) as db:
            batch_row = db.execute("select txid,state from batches where bid=?", (evidence["bid"],)).fetchone()
        batch = {"txid": batch_row[0] if batch_row else None, "state": batch_row[1] if batch_row else None}
        step("recovery adopted the independently observed commitment transaction",
             {"txid": batch.get("txid"), "state": batch.get("state")},
             {"txid": evidence["txid"], "state": "mined"})
        with sqlite3.connect(controller_db.resolve().as_uri() + "?mode=ro", uri=True) as db:
            adopted_row = db.execute("select raw,ancestors from batches where bid=?", (evidence["bid"],)).fetchone()
        decoded = stack.btc().call("decoderawtransaction", adopted_row[0]) if adopted_row and adopted_row[0] else {}
        step("adopted commitment bytes and unconfirmed ancestors are archived",
             {"captured": bool(adopted_row and adopted_row[0]), "decoded_txid": decoded.get("txid"),
              "ancestors": json.loads(adopted_row[1] or "null") if adopted_row else None},
             {"captured": True, "decoded_txid": evidence["txid"], "ancestors": []})
    step("fulfilled sale retains its first receipt after restore", {"status": buyer.get(link)["status"],
         "same_receipt": operator.get("/operator/orders/o1")["fulfillment"] == receipt}, {"status": "fulfilled", "same_receipt": True})
    step("certificate bytes require fresh verification", buyer.get(link)["certificate_available"], False)
    if getattr(run, "lost_broadcast_evidence", None):
        # The restored subs tree is the later b2 commitment. Certificates
        # regenerated from it may use that later root only once the root is
        # final and covered, so this scenario must reach the ordinary finality
        # horizon rather than merely confirming the adopted transaction.
        run.mine(187)
        watched = run.certify_when_covered(evidence["bid"])
        step("adopted commitment reaches finality through ordinary observation", watched["state"], "final")
    verified = command("certify", "b1", "--confirm", "b1")
    step("real libveritas restores the original certificate", verified["members"]["o1"]["delivered"], True)
    if before_resume is None:
        step("restored cancelled refund remains settled", operator.get("/operator/orders/o2")["refunded_total"], PRICE)
    else:
        before_resume()
    operator.post("/operator/pause", {"paused": False})
    new_handle = "three" + SPACE_A
    new_recipient = run.buyer_script()
    operator.post("/operator/listings", {"handle": new_handle, "price_sats": PRICE})
    request = buyer.post("/requests", {"handle": new_handle, "script_pubkey": new_recipient})
    quote = buyer.post(request["order_link"] + "/quote", {})
    run.pay(quote["address"], PRICE)
    run.mine(3)
    deadline = time.monotonic() + 60
    while buyer.get(request["order_link"])["status"] != "converted":
        if time.monotonic() >= deadline:
            raise AssertionError("post-recovery payment did not convert")
        time.sleep(0.5)
    prepared = command("prepare", SPACE_A)
    step("restored tree and wallet prepare another batch", prepared["state"], "checkpointed")

    def order_id_for(handle):
        recovered = json.loads(runtime_file.read_text())
        with sqlite3.connect(Path(recovered["database"]).resolve().as_uri() + "?mode=ro", uri=True) as db:
            matches = [json.loads(row[0])["id"] for row in db.execute("select value from records where kind='sales_order'")
                       if json.loads(row[0]).get("handle") == handle]
        if len(matches) != 1:
            raise AssertionError(f"expected exactly one order for {handle}")
        return matches[0]

    new_oid = order_id_for(new_handle)
    step("explicit post-recovery sale enters the continued batch", {"oid": new_oid, "member": new_oid in prepared["members"]},
         {"oid": new_oid, "member": True})
    issued = command("issue", prepared["bid"], "--fee-rate", "1", "--confirm", prepared["bid"])
    step("continued issuance sends a new bound commitment", issued["state"], "broadcast")
    run.mine(187)
    delivered = run.certify_when_covered(prepared["bid"])
    step("continued issuance verifies every new certificate", all(m["delivered"] for m in delivered["members"].values()), True)
    published = run.publish_and_fulfill(prepared["bid"], prepared["members"])
    step("continued issuance reaches verified relay delivery", published["outstanding"], [])
    post_view = buyer.get(request["order_link"])
    step("explicit post-recovery sale is fulfilled through its private link", {"oid": new_oid, "status": post_view["status"]},
         {"oid": new_oid, "status": "fulfilled"})
    certificate = run.verify_certificate_download(request["order_link"], new_handle, new_recipient, "post-recovery-buyer-verification")
    step("post-recovery buyer certificate independently verifies exact handle and recipient",
         {key: certificate[key] for key in ("exit", "verified", "script", "sovereignty")},
         {"exit": 0, "verified": True, "script": True, "sovereignty": "sovereign"})
    return dict(quote=quote, request=request, prepared=prepared, published=published, new_oid=new_oid, certificate=certificate)
