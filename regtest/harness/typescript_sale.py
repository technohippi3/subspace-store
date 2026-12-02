"""One real Spaces-stack sale through the standalone TypeScript process.

The existing chain/setup harness creates only throwaway fixtures. The
purchase uses the TypeScript buyer JSON API and shipped attended runner;
certificate and relay verification use real libveritas, never a stand-in.
This is regtest evidence, not buyer-client or public-pilot acceptance.
"""
import hashlib
import json
import os
import secrets
import shutil
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

from .procs import OPERATOR_WALLET, PORTS, bitcoind_version, relay_enabled, relay_url, subs_bin, subs_capabilities
from .rpc import Http
from .scenarios import PRICE, SPACE_A, VERIFIER, Run

ROOT = Path(__file__).resolve().parents[2]
BUYER_PORT, OPERATOR_PORT = 18951, 18952


def wait(work, timeout=120):
    end = time.monotonic() + timeout
    while True:
        try:
            return work()
        except RuntimeError:
            raise
        except Exception:
            if time.monotonic() >= end:
                raise
            time.sleep(0.25)


def sale(run, recovery=None, buyer_wallet=None, lost_broadcast=False):
    stack, report = run.stack, run.report
    scenario = "TypeScript process, shipped runner and real Spaces/relay sale"

    def step(what, got, expected):
        report.step(scenario, None, what, got, expected, match=got == expected)
        if got != expected:
            raise AssertionError(what)

    # Reuse only fixture setup. No purchase touches this bootstrap registry.
    run.start()
    run.registry.shutdown()
    if run.controller is not None:
        run.controller.close()
    runtime = stack.dir / "typescript"
    runtime.mkdir(mode=0o700)
    journal = run.offhost / "typescript-store"
    journal.mkdir(parents=True, mode=0o700)
    operator_token = runtime / "operator-token"
    operator_token.write_text(secrets.token_hex(24))
    operator_token.chmod(0o600)
    config = {
        "version": 1, "network": "regtest",
        "database": str(runtime / "store.db"), "journalDirectory": str(journal),
        "listen": {"buyer": BUYER_PORT, "operator": OPERATOR_PORT, "subs": PORTS["registry"]},
        "core": {"url": f"http://127.0.0.1:{PORTS['core_proxy']}/",
                 "cookiePath": str(stack.btc_cookie()), "wallet": "store"},
        "credentials": {"operator": str(operator_token), "subs": str(stack.dir / "registry-token")},
        "riskBudgetSats": 100_000,
        "refundPolicy": {"minimumRate": 1000, "maximumRate": 100_000, "fallbackRate": 2000,
                         "buyerFeeCeiling": 300, "confirmationTarget": 6,
                         "maximumFee": 10_000, "maximumRefund": 100_000},
        "merchantDestinations": [], "pollMilliseconds": 500,
    }
    file = runtime / "config.json"
    file.write_text(json.dumps(config))
    operator = Http(f"http://127.0.0.1:{OPERATOR_PORT}", token=operator_token.read_text().strip())
    buyer = Http(f"http://127.0.0.1:{BUYER_PORT}")

    def start():
        process = stack._spawn("registry", [str(node_link), str(ROOT / "ts/src/main.ts"), str(file)], env=project_env)

        def ready():
            if process.poll() is not None:
                raise RuntimeError("TypeScript process exited; retained registry log has details")
            status = operator.get("/operator/status")
            assert status["chain"]["network"] == "regtest"
            return status
        return wait(ready)

    def restart():
        # Kill only this run's store; Core, spaced, subs and relay keep running.
        pid = stack._pid("registry")
        if pid is not None:
            import signal
            os.kill(pid, signal.SIGKILL)
            def stopped():
                assert not stack._alive(pid), "store still alive"
            wait(stopped)
        return start()

    pinned_node = Path.home() / ".nvm/versions/node/v24.14.0/bin/node"
    node_executable = str(pinned_node) if pinned_node.exists() else shutil.which("node")
    if not node_executable:
        raise RuntimeError("node executable unavailable")
    no_python_bin = stack.dir / "no-python-bin"
    no_python_bin.mkdir(exist_ok=True)
    node_link = no_python_bin / "node"
    if node_link.exists() and Path(node_link.readlink()) != Path(node_executable):
        node_link.unlink()
    if not node_link.exists():
        node_link.symlink_to(node_executable)
    project_env = {"PATH": str(no_python_bin), "HOME": os.environ.get("HOME", "")}
    node_version = subprocess.run([node_executable, "--version"], capture_output=True, text=True, timeout=10).stdout.strip()
    python_free = {"PATH": str(no_python_bin), "python": shutil.which("python", path=str(no_python_bin)),
                   "python3": shutil.which("python3", path=str(no_python_bin))}
    report.meta["operator_project_environment"] = python_free
    report.meta["operator_node"] = {"executable": node_executable, "version": node_version,
                                    "sha256": hashlib.sha256(Path(node_executable).read_bytes()).hexdigest()}
    report.meta["python_test_driver"] = {"executable": sys.executable, "version": sys.version.split()[0],
                                          "role": "test orchestration and independent chain/wallet evidence only"}
    if python_free["python"] is not None or python_free["python3"] is not None:
        raise RuntimeError("Python is visible in the operator project environment")

    adapter_url = f"http://127.0.0.1:{PORTS['adapter']}"
    adapter_work = runtime / "adapter-artifacts"
    adapter_work.mkdir(mode=0o700)
    adapter_config_file = runtime / "live-adapter.json"

    def start_adapter():
        if stack.running("adapter"):
            return
        adapter_config = {
            "port": PORTS["adapter"],
            "coreUrl": f"http://127.0.0.1:{PORTS['core_proxy']}",
            "coreCookiePath": str(stack.btc_cookie()),
            "spacedUrl": f"http://127.0.0.1:{PORTS['spaced']}",
            "spacedCookiePath": str(stack.spaced_cookie()),
            "subsUrl": f"http://127.0.0.1:{PORTS['subs_proxy']}",
            "relayUrl": relay_url(),
            "verifierPath": str(VERIFIER),
            "operatorWallet": OPERATOR_WALLET,
            "workDirectory": str(adapter_work),
            "storeRegistryUrl": f"http://127.0.0.1:{PORTS['registry']}",
            "storeRegistryToken": (stack.dir / "registry-token").read_text().strip(),
        }
        adapter_config_file.write_text(json.dumps(adapter_config))
        process = stack._spawn("adapter", [str(node_link), str(ROOT / "ts/regtest/live-adapter-main.ts"), str(adapter_config_file)],
                               env=project_env)
        def ready():
            if process.poll() is not None:
                raise RuntimeError("live adapter exited; retained adapter log has details")
            row = Http(adapter_url, timeout=5).get("/status", timeout=5)
            assert isinstance(row, dict)
        wait(ready)
        token = (stack.dir / "registry-token").read_text().strip()
        stack.subs().post("/config", {"prover_endpoint": f"http://127.0.0.1:{PORTS['prover']}",
                                      "registry_endpoint": adapter_url, "registry_auth_token": token,
                                      "registry_auto_sync": False})
        run.adapter_url = adapter_url
    run.start_adapter = start_adapter

    status = start()
    step("new store starts paused with live Core network", {"paused": status["paused"], "network": status["chain"]["network"]},
         {"paused": True, "network": "regtest"})
    host = {
        "network": "regtest",
        "store": {"implementation": "typescript", "url": operator.base,
                  "operator_token_file": str(operator_token), "db": config["database"], "journal_dir": str(journal)},
        "controller": {"dir": str(stack.dir / "runner"), "journal_dir": str(run.offhost / "runner"),
                       "journal_name": "controller", "operator_wallet": OPERATOR_WALLET},
        "bitcoind": {"url": f"http://127.0.0.1:{PORTS['core_proxy']}", "cookie_file": str(stack.btc_cookie())},
        "spaced": {"url": f"http://127.0.0.1:{PORTS['spaced']}", "cookie_file": str(stack.spaced_cookie())},
        "subs": {"url": f"http://127.0.0.1:{PORTS['subs']}", "write_url": f"http://127.0.0.1:{PORTS['subs_proxy']}",
                 "data_dir": str(stack.subs_dir), "capabilities": subs_capabilities(),
                 "stop_command": [str(node_link), str(ROOT / "ts/regtest/subs-control.ts"), "stop-subs", stack.run],
                 "start_command": [str(node_link), str(ROOT / "ts/regtest/subs-control.ts"), "start-subs", stack.run,
                                   str(subs_bin()), *( [relay_url()] if relay_enabled() else [] )]},
        "relay": {"url": relay_url()}, "verifier": str(VERIFIER),
    }
    runner_file = runtime / "runner.json"
    runner_file.write_text(json.dumps(host))
    controller_file = runtime / "controller-config.json"
    controller_dir = stack.dir / "runner"
    controller_journal_dir = run.offhost / "runner"

    def write_controller_config():
        runtime.mkdir(mode=0o700, exist_ok=True)
        adapter_work.mkdir(mode=0o700, exist_ok=True)
        current_config = json.loads(file.read_text()) if file.exists() else config
        current_host = json.loads(runner_file.read_text()) if runner_file.exists() else host
        current_controller_dir = Path(current_host["controller"]["dir"])
        current_controller_dir.mkdir(mode=0o700, exist_ok=True)
        controller_journal_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        (controller_journal_dir / "snapshots").mkdir(mode=0o700, exist_ok=True)
        controller_file.write_text(json.dumps({
            "version": 1, "space": SPACE_A.removeprefix("@"),
            "minimumFeeRateSatVb": 1, "maximumFeeRateSatVb": 4,
            "store": {"url": operator.base, "operatorTokenPath": str(operator_token),
                      "database": current_config["database"], "journalDirectory": str(journal)},
            "controller": {"database": str(current_controller_dir / "controller.db"),
                           "journalDirectory": str(controller_journal_dir), "journalName": "controller"},
            "subs": {"url": adapter_url, "statusUrl": f"http://127.0.0.1:{PORTS['subs']}",
                     "dataDirectory": str(stack.subs_dir)},
            "chain": {"url": adapter_url},
            "checkpoint": {"snapshotDirectory": str(controller_journal_dir / "snapshots"),
                           "stopCommand": [str(node_link), str(ROOT / "ts/regtest/subs-control.ts"), "stop-subs", stack.run],
                           "startCommand": [str(node_link), str(ROOT / "ts/regtest/subs-control.ts"), "start-subs", stack.run,
                                            str(subs_bin()), *([relay_url()] if relay_enabled() else [])],
                           "commandTimeoutMilliseconds": 30000, "readyTimeoutMilliseconds": 30000},
        }))
    run.write_controller_config = write_controller_config

    def operator_process(script, args, timeout=3600):
        return subprocess.run([str(node_link), str(script), *args], cwd=ROOT,
                              capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL,
                              env=project_env)

    controller_operations = {"prepare", "continue", "inspect", "issue", "certify", "publish", "fulfill"}
    seller_operations = {"status", "refund", "refund-status", "broadcast-refund"}

    def command(*args, expected=0):
        operation = args[0]
        if operation in controller_operations:
            start_adapter()
            write_controller_config()
            translated = ["prepare", "--confirm", args[1]] if operation == "prepare" and len(args) == 2 else list(args)
            argv = [str(ROOT / "ts/src/controller.ts"), str(controller_file), *translated]
        elif operation in seller_operations:
            argv = [str(ROOT / "ts/src/seller.ts"), str(file), *args]
        else:
            raise ValueError(f"unsupported TypeScript operator command {operation}")
        result = operator_process(argv[0], argv[1:])
        with (stack.logs / "typescript-runner.log").open("a") as log:
            log.write(f"typescript-operator {' '.join(args)}: exit {result.returncode}\n{result.stdout}{result.stderr}\n")
        if operation == "broadcast-refund" and result.returncode != 0 and "seller command failed" in result.stderr:
            for _ in range(3):
                time.sleep(5)
                result = operator_process(argv[0], argv[1:])
                with (stack.logs / "typescript-runner.log").open("a") as log:
                    log.write(f"typescript-operator {' '.join(args)} retry: exit {result.returncode}\n{result.stdout}{result.stderr}\n")
                if result.returncode == 0 or "seller command failed" not in result.stderr:
                    break
        if operation == "prepare" and result.returncode != 0 and any(
                text in result.stderr for text in ("registry pending response unavailable", "batch-entry inspection unavailable")):
            for _ in range(5):
                time.sleep(5)
                retry_argv = argv
                cfg = json.loads(controller_file.read_text())
                with sqlite3.connect(cfg["controller"]["database"]) as db:
                    row = db.execute("select bid,state from batches order by cast(substr(bid,2) as integer) desc limit 1").fetchone()
                if row and row[1] not in ("broadcast", "mined", "final"):
                    retry_argv = [str(ROOT / "ts/src/controller.ts"), str(controller_file), "continue", row[0], "--confirm", row[0]]
                result = operator_process(retry_argv[0], retry_argv[1:])
                with (stack.logs / "typescript-runner.log").open("a") as log:
                    log.write(f"typescript-operator {' '.join(args)} retry: exit {result.returncode}\n{result.stdout}{result.stderr}\n")
                if result.returncode == 0 or not any(
                        text in result.stderr for text in ("registry pending response unavailable", "batch-entry inspection unavailable")):
                    break
        if result.returncode != 0:
            if expected:
                return {"error": result.stderr.strip()}
            raise RuntimeError(f"TypeScript operator {args[0]} exited {result.returncode}; retained log has details")
        value = json.loads(result.stdout)
        if operation == "prepare" and value.get("state") != "checkpointed":
            value = command("continue", value["bid"], "--confirm", value["bid"])
        if operation == "certify":
            value["members"] = {oid: {"verified": row["ok"], "delivered": row["stored"]}
                                for oid, row in value.get("certificates", {}).items()}
        return value

    def spawn_command(*args):
        start_adapter()
        write_controller_config()
        log = open(stack.logs / "runner-held.log", "ab")
        process = subprocess.Popen([str(node_link), str(ROOT / "ts/src/controller.ts"), str(controller_file), *args], cwd=ROOT,
                                   stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                   start_new_session=True, env=project_env)
        (stack.pids / "runner-held.pid").write_text(str(process.pid))
        return process

    def certify_when_covered(bid):
        for _ in range(8):
            result = command("certify", bid, "--confirm", bid, expected=1)
            if "error" not in result:
                return result
            if not any(word in result["error"] for word in ("anchor", "not final", "covered", "chain changed")):
                raise RuntimeError(f"certify failed: {result['error'][:500]}")
            run.mine(12)
        raise RuntimeError("certificate verification did not become covered")

    def publish_and_fulfill(bid, oids):
        if isinstance(oids, str):
            oids = [oids]
        published = None
        initial_outstanding = []
        final_status = {}
        for _ in range(12):
            result = command("publish", bid, "--confirm", bid)
            rows = result.get("results") or []
            if not initial_outstanding:
                initial_outstanding = list(result.get("outstanding") or [])
            for row in rows:
                for oid, value in (row.get("publish_status") or {}).items():
                    final_status[oid] = value
            if all(final_status.get(oid) == "final" for oid in initial_outstanding):
                published = result
                break
            if not initial_outstanding and any(row.get("called") is False and row.get("why") == "no outstanding members" for row in rows):
                published = result
                break
            time.sleep(1)
        if published is None:
            raise RuntimeError("publication did not reach final status")
        deliveries = {}
        fulfillment = None
        for oid in oids:
            delivery = None
            for _ in range(8):
                result = command("fulfill", bid, oid, "--confirm", oid)
                row = result.get("delivery") or {}
                if row.get("confirmed") is True and (row.get("fulfillment") or {}).get("acknowledged") is True:
                    delivery = result
                    break
                time.sleep(2)
            if delivery is None:
                raise RuntimeError(f"fulfillment was not acknowledged for {oid}")
            deliveries[oid] = delivery["delivery"]
            fulfillment = delivery
        outstanding = [oid for oid in initial_outstanding if final_status.get(oid) != "final"]
        return {"publication": published, "delivery": deliveries, "outstanding": outstanding, "fulfillment": fulfillment}

    def verify_certificate_download(link, handle, recipient, evidence_name):
        message = buyer.get(link + "/certificate", raw=True)
        evidence = stack.dir / evidence_name
        evidence.mkdir(mode=0o700, exist_ok=True)
        message_file = evidence / f"{handle}.certificate"
        message_file.write_bytes(message)
        anchors = evidence / "anchors.json"
        anchors.write_text(json.dumps(run.controller.root_anchors() if run.controller else run.chain.root_anchors()))
        verified = subprocess.run([str(VERIFIER), str(message_file), str(anchors)], capture_output=True, text=True, timeout=30)
        verdict = json.loads(verified.stdout)
        (evidence / f"{handle}.libveritas.json").write_text(verified.stdout)
        zone = next((z for z in verdict.get("zones", []) if z.get("handle") == handle), {})
        space_zone = next((z for z in verdict.get("zones", []) if z.get("handle") == SPACE_A), {})
        return {"exit": verified.returncode, "verified": verdict.get("verified"),
                "script": zone.get("script_pubkey") == recipient, "sovereignty": zone.get("sovereignty"),
                "root": space_zone.get("commitment_root"), "height": space_zone.get("commitment_height"),
                "message": message}
    run.certify_when_covered = certify_when_covered
    run.publish_and_fulfill = publish_and_fulfill
    run.verify_certificate_download = verify_certificate_download

    handle = "one" + SPACE_A
    recipient = run.buyer_script()
    step("journaled listing", operator.post("/operator/listings", {"handle": handle, "price_sats": PRICE}),
         {"handle": handle, "price_sats": PRICE, "acknowledged": True})
    step("explicit admission enable", operator.post("/operator/pause", {"paused": False}), {"paused": False, "acknowledged": True})
    requested = buyer.post("/requests", {"handle": handle, "script_pubkey": recipient})
    link = requested["order_link"]
    quote = buyer.post(link + "/quote", {})
    step("buyer quote is acknowledged", {"status": quote["status"], "price": quote["price_sats"], "acknowledged": quote["acknowledged"]},
         {"status": "quoted", "price": PRICE, "acknowledged": True})
    run.pay(quote["address"], PRICE)
    restart()
    run.mine(3)

    def converted():
        result = operator.get("/operator/orders/o1")
        assert result["status"] == "converted"
        return result
    wait(converted)
    step("background observation converts payment after crash/restart", buyer.get(link)["status"], "converted")
    prepared = command("prepare", SPACE_A)
    step("real subs proof and coordinated snapshot", {"state": prepared["state"], "members": prepared["members"]},
         {"state": "checkpointed", "members": ["o1"]})
    bid = prepared["bid"]
    command("issue", bid, expected=3)
    step("missing send confirmation retains converted sale", buyer.get(link)["status"], "converted")
    issued = command("issue", bid, "--fee-rate", "1", "--confirm", bid)
    step("confirmed original commitment send", issued["state"], "broadcast")
    restart()
    run.mine(187)
    certified = certify_when_covered(bid)
    step("real libveritas certificate accepted by TypeScript", {key: certified["members"]["o1"][key] for key in ("verified", "delivered")},
         {"verified": True, "delivered": True})
    restart()
    message = buyer.get(link + "/certificate", raw=True)
    evidence = stack.dir / "buyer-verification"
    evidence.mkdir()
    message_file = evidence / f"{handle}.certificate"
    message_file.write_bytes(message)
    anchors = evidence / "anchors.json"
    anchors.write_text(json.dumps(run.controller.root_anchors() if run.controller else run.chain.root_anchors()))
    verified = subprocess.run([str(VERIFIER), str(message_file), str(anchors)], capture_output=True, text=True, timeout=30)
    verdict = json.loads(verified.stdout)
    (evidence / f"{handle}.libveritas.json").write_text(verified.stdout)
    zone = next(z for z in verdict["zones"] if z["handle"] == handle)
    step("download independently verifies exact sovereign recipient", {"exit": verified.returncode, "verified": verdict["verified"],
         "script": zone["script_pubkey"] == recipient, "sovereignty": zone["sovereignty"]},
         {"exit": 0, "verified": True, "script": True, "sovereignty": "sovereign"})
    from .publication import _subs_seed_line
    step("publication seed is the isolated local relay", _subs_seed_line(stack), relay_url())
    published = publish_and_fulfill(bid, "o1")
    step("real relay query verifies delivery", {"confirmed": published["delivery"]["o1"]["confirmed"], "outstanding": published["outstanding"]},
         {"confirmed": True, "outstanding": []})
    receipt = operator.get("/operator/orders/o1")["fulfillment"]
    restart()
    step("fulfilled sale and first receipt survive process crash", {"status": buyer.get(link)["status"],
         "same_receipt": operator.get("/operator/orders/o1")["fulfillment"] == receipt,
         "same_certificate": buyer.get(link + "/certificate", raw=True) == message},
         {"status": "fulfilled", "same_receipt": True, "same_certificate": True})
    from .typescript_refund import prepare, refund
    if lost_broadcast:
        pending_refund = prepare(run, buyer, operator, command, restart, wallet=buyer_wallet)
        run.pending_refund = pending_refund
        lost_handle = "lost" + SPACE_A
        operator.post("/operator/listings", {"handle": lost_handle, "price_sats": PRICE})
        lost_request = buyer.post("/requests", {"handle": lost_handle, "script_pubkey": run.buyer_script()})
        lost_quote = buyer.post(lost_request["order_link"] + "/quote", {})
        run.pay(lost_quote["address"], PRICE)
        run.mine(3)
        def lost_converted():
            assert buyer.get(lost_request["order_link"])["status"] == "converted"
        wait(lost_converted)
        lost_prepared = command("prepare", SPACE_A)
        step("lost-replay batch is checkpointed before its only send", lost_prepared["state"], "checkpointed")
        (stack.dir / "subs_proxy.ctl").write_text(json.dumps({"hold_response": "/broadcast", "count": 1}))
        held_process = spawn_command("issue", lost_prepared["bid"], "--fee-rate", "1", "--confirm", lost_prepared["bid"])
        proxy = Http(f"http://127.0.0.1:{PORTS['subs_proxy']}", timeout=10)
        def held_answer():
            held = proxy.get("/__proxy__").get("held") or []
            assert held, "no broadcast answer held"
            return held[0]
        held = wait(held_answer)
        lost_txid = json.loads(held["upstream_response"])["txid"]
        def network_observation():
            row = run.stack.net().call("getrawtransaction", lost_txid, True)
            assert row.get("txid") == lost_txid
            return row
        independent = wait(network_observation, timeout=30)
        journal_row = None
        for line in (run.offhost / "runner" / "controller.jsonl").read_text().splitlines():
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if row.get("kind") == "batch" and row.get("batch", {}).get("bid") == lost_prepared["bid"]:
                journal_row = row["batch"]
        broadcast_log = proxy.get("/__proxy__").get("broadcasts") or []
        matching_broadcasts = sum(1 for row in broadcast_log if lost_txid in row.get("upstream_response", ""))
        evidence = {"bid": lost_prepared["bid"], "txid": lost_txid, "held": held, "broadcasts_before_loss": matching_broadcasts,
                    "independent_chain_observation": {"txid": independent.get("txid"), "in_mempool": not bool(independent.get("blockhash"))},
                    "journal_before_loss": {key: (journal_row or {}).get(key) for key in ("state", "intent", "attempted", "txid", "answer")},
                    "runner_waiting": held_process.poll() is None}
        run.lost_broadcast_evidence = evidence
        step("real broadcast reached the network while its reply was withheld",
             {"txid_observed": independent.get("txid") == lost_txid, "runner_waiting": evidence["runner_waiting"], "one_broadcast": matching_broadcasts == 1,
              "journaled": evidence["journal_before_loss"]},
             {"txid_observed": True, "runner_waiting": True, "one_broadcast": True,
              "journaled": {"state": "issuing", "intent": 1, "attempted": 0, "txid": None, "answer": None}})
    else:
        refund(run, buyer, operator, command, restart, wallet=buyer_wallet)
    if recovery is None:
        from .typescript_reconciliation import reconcile
        recovery = reconcile
    recovery(run, buyer, operator, command, restart, file, runner_file, link, receipt)
    report.meta["operator_workflow_scope_note"] = "shipped TypeScript controller/seller workflow; Python runner preparation-availability extension is outside this milestone"


def main(argv):
    if os.environ.get("SUBSPACE_TYPESCRIPT_STACK_ISOLATED") != "1" or os.environ.get("SUBSPACE_RELAY") != "1":
        raise RuntimeError("run through regtest/run-typescript-sale.sh")
    if len(argv) not in (2, 3) or len(argv) == 3 and argv[2] != "whole-host":
        raise ValueError("expected a run id and optional whole-host mode")
    whole_host = len(argv) == 3
    recovery, wallet = None, None
    if whole_host:
        from .recovery import RecoveryRun
        from .typescript_host_recovery import recover_host
        run = RecoveryRun(argv[1])
        recovery, wallet = recover_host, run.stack.net("buyer")
    else:
        run = Run(argv[1])
    files = sorted([*ROOT.glob("ts/src/**/*.ts"), ROOT / "ts/regtest/live-adapter.ts", ROOT / "ts/regtest/live-adapter-main.ts",
                    ROOT / "ts/regtest/subs-control.ts", *ROOT.glob("controller/*.py"),
                    *ROOT.glob("runner/*.py"), Path(__file__), Path(__file__).with_name("typescript_refund.py"),
                    Path(__file__).with_name("report.py"), Path(__file__).with_name("typescript_reconciliation.py"),
                    Path(__file__).with_name("typescript_preparation_availability.py"),
                    Path(__file__).with_name("procs.py"), ROOT / "regtest/run-typescript-sale.sh",
                    *([Path(__file__).with_name(n) for n in ("typescript_host_recovery.py", "recovery.py", "service.py")]
                      if whole_host else []), *([ROOT / "regtest/run-typescript-recovery.sh"] if whole_host else [])])
    scope = "real Spaces-stack sale/refund and application/controller/subs restore with continued issuance; wallets and Core stay live, no whole-host gate"
    if whole_host:
        scope = "known-history whole-host TypeScript recovery from onboarding wallet backups, journals and coordinated subs snapshot; independent network and buyer wallets survive"
    run.report.meta.update({"scope": scope,
                            "comparison_source": "fixed_spec",
                            "core": bitcoind_version(),
                            "subs_binary": {"name": subs_bin().name, "sha256": hashlib.sha256(subs_bin().read_bytes()).hexdigest()}, "source_files": {
                                str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in files}})
    try:
        sale(run, recovery=recovery, buyer_wallet=wallet, lost_broadcast=whole_host)
    except BaseException as exc:
        run.report.meta["error"] = f"{type(exc).__name__}: {exc}"
        run.report.save()
        raise
    finally:
        run.stack.stop_all()
        run.report.save()
        (run.stack.dir / "report.md").write_text(run.report.markdown())
    return run.report.exit_code()


if __name__ == "__main__":
    sys.exit(main(sys.argv))
