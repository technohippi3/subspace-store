"""Known-history whole-host replacement. No old host files are recovery inputs."""
import json
import secrets
import sqlite3
import time
from pathlib import Path

from .procs import OPERATOR_WALLET, PORTS
from .recovery import HOST_PROCESSES
from .rpc import Http
from .scenarios import PRICE, SPACE_A
from .typescript_reconciliation import reconcile


def recover_host(run, buyer, operator, command, restart, runtime_file, runner_file, link, receipt):
    stack = run.stack
    scenario = "TypeScript known-history whole-host recovery from onboarding backups"

    def step(label, actual, expected):
        run.report.step(scenario, None, label, actual, expected, match=actual == expected)
        if actual != expected:
            raise AssertionError(label)

    # Two acknowledged but undetected invoices: one is paid while the host
    # is absent, and one stays unpaid, including through the wallet rescan.
    invoices = []
    for name in ("four", "five"):
        operator.post("/operator/listings", {"handle": name + SPACE_A, "price_sats": PRICE})
        recipient = run.buyer_script()
        requested = buyer.post("/requests", {"handle": name + SPACE_A, "script_pubkey": recipient})
        invoices.append((requested["order_link"], buyer.post(requested["order_link"] + "/quote", {}), recipient, name + SPACE_A))
    config = json.loads(runtime_file.read_text())
    host = json.loads(runner_file.read_text())
    with sqlite3.connect(Path(config["database"]).resolve().as_uri() + "?mode=ro", uri=True) as db:
        before_store = db.execute("select store from store_meta where id=1").fetchone()[0]
        addresses = {json.loads(r[0])["destination"]["address"] for r in db.execute("select value from records where kind='sales_order'")}
    # Configuration is part of operator recovery material. Token values and
    # the seller databases/cache are deliberately absent from this set.
    (stack.recovery_set / "typescript-config.json").write_text(json.dumps(config))
    (stack.recovery_set / "typescript-runner.json").write_text(json.dumps(host))
    world_pids = {name: stack._pid(name) for name in ("network", "world_spaced", "certrelay")}
    started = time.monotonic()
    for name in HOST_PROCESSES:
        stack.kill(name)
    lost = stack.dir / "lost-typescript-host"
    lost.mkdir(mode=0o700)
    for path in [*stack.host_paths(), runtime_file.parent, stack.dir / "buyer-verification"]:
        if path.exists():
            path.rename(lost / path.name)
    step("all seller data paths are absent before replacement", any(p.exists() for p in stack.host_paths()) or runtime_file.exists(), False)
    step("network, buyer wallets and relay survive seller loss", {name: stack._pid(name) for name in world_pids}, world_pids)
    payment = stack.net("buyer").call("sendtoaddress", invoices[0][1]["address"], PRICE / 100_000_000)
    miner = stack.net("miner").call("getnewaddress", "", "bech32m")
    stack.net().call("generatetoaddress", 6, miner)
    run.chain.world_synced()

    # Every path used below is new or in the declared off-host recovery
    # set. The quarantined old host remains untouched for failure analysis.
    stack.new_host()
    stack.start_bitcoind()
    run.chain.host_synced(timeout=1800, spaced=False)
    stack.start_spaced()
    run.chain.host_synced(timeout=1800)
    backup = json.loads((stack.recovery_set / "operator-wallet.json").read_text())
    stack.spaced().call("walletimport", backup)
    run._wait_wallet()
    stack.btc().call("restorewallet", "store", str(stack.recovery_set / "store-wallet.bak"))
    step("fresh Core and Spaces wallets rescan to the surviving chain", {
        "same_tip": stack.btc().call("getbestblockhash") == stack.net().call("getbestblockhash"),
        "store_loaded": "store" in stack.btc().call("listwallets"),
        "space_owned": SPACE_A in run._owned()}, {"same_tip": True, "store_loaded": True, "space_owned": True})
    stack.start_proxies()
    stack.start_prover()
    runtime_file.parent.mkdir(mode=0o700)
    config = json.loads((stack.recovery_set / "typescript-config.json").read_text())
    host = json.loads((stack.recovery_set / "typescript-runner.json").read_text())
    # Throwaway replacement-host credentials, never printed or retained.
    for file in config["credentials"].values():
        p = Path(file)
        p.write_text(secrets.token_hex(24))
        p.chmod(0o600)
    operator.token = Path(config["credentials"]["operator"]).read_text().strip()
    runtime_file.write_text(json.dumps(config))
    runner_file.write_text(json.dumps(host))
    # Shared application/controller/subs restore path; it also checks paused
    # startup, the original receipt, settled refund and continued issuance.
    def configure_restored_subs():
        # On a replacement host the operator supplies runtime credentials
        # independently of old snapshots, before resuming admission. The live
        # adapter is host-local operator infrastructure and receives the fresh
        # registry credential before the controller resumes work.
        run.start_adapter()
        run.write_controller_config()
        endpoint = run.adapter_url
        token = Path(config["credentials"]["subs"]).read_text().strip()
        stack.subs().post("/config", {"registry_endpoint": endpoint,
                                   "registry_auth_token": token, "registry_auto_sync": False})
        tested = stack.subs().post("/config/test/registry", {"endpoint": endpoint})
        step("replacement runtime credential reaches the paused store through subs", tested["success"], True)

    def prove_pending_refund():
        pending = getattr(run, "pending_refund", None)
        evidence = getattr(run, "lost_broadcast_evidence", None)
        if not pending or not evidence:
            raise AssertionError("lost broadcast or pending refund evidence missing")
        proxy_state = stack.subs(via_proxy=True).get("/__proxy__")
        step("recovery adds no commitment broadcast", {"before_loss": evidence["broadcasts_before_loss"],
             "after_recovery": len(proxy_state.get("broadcasts") or [])}, {"before_loss": 1, "after_recovery": 0})
        view = buyer.get(pending["link"])
        groups = [group for group in view["refund_groups"] if group["id"] == pending["gid"]]
        recovered_config = json.loads(runtime_file.read_text())
        with sqlite3.connect(Path(recovered_config["database"]).resolve().as_uri() + "?mode=ro", uri=True) as db:
            rows = [json.loads(row[0]) for row in db.execute("select value from records where kind='refund_group'")]
        raw = next(row["transaction"]["raw"] for row in rows if row["id"] == pending["gid"])
        core_proxy = Http(f"http://127.0.0.1:{PORTS['core_proxy']}", timeout=10)
        core_sends = lambda: [row for row in (core_proxy.get("/__proxy__").get("sendrawtransaction") or []) if raw in row.get("request", "")]
        automatic_send = pending["txid"] in stack.btc().call("getrawmempool")
        step("pending refund group transaction and reservation survive unsent", {
            "groups": len(groups), "txid": groups and groups[0].get("txid"), "reserved": view["reserved_refund_sats"],
            "automatic_send": automatic_send, "automatic_core_sends": len(core_sends())},
            {"groups": 1, "txid": pending["txid"], "reserved": pending["reserved"], "automatic_send": False, "automatic_core_sends": 0})
        sent = command("broadcast-refund", pending["gid"], "--confirm", pending["gid"], "--txid", pending["txid"])
        restart()
        repeated = command("broadcast-refund", pending["gid"], "--confirm", pending["gid"], "--txid", pending["txid"])
        step("explicit refund confirmation sends once across retry", {
            "first": {"status": sent["status"], "txid": sent["txid"]},
            "retry": {"txid": repeated["txid"], "intents": repeated["broadcast_intents"]},
            "mempool": pending["txid"] in stack.btc().call("getrawmempool"),
            "matching_core_sends": len(core_sends())},
            {"first": {"status": "mempool", "txid": pending["txid"]},
             "retry": {"txid": pending["txid"], "intents": 1}, "mempool": True, "matching_core_sends": 1})

    continued = reconcile(run, buyer, operator, command, restart, runtime_file, runner_file, link, receipt,
                          configure=configure_restored_subs, before_resume=prove_pending_refund)
    recovered_config = json.loads(runtime_file.read_text())
    with sqlite3.connect(Path(recovered_config["database"]).resolve().as_uri() + "?mode=ro", uri=True) as db:
        after_store = db.execute("select store from store_meta where id=1").fetchone()[0]
    step("store identity survives journal-only host replacement", after_store, before_store)
    step("first new quote skips every historical payment address", continued["quote"]["address"] in addresses, False)
    def order_id_for(handle):
        with sqlite3.connect(Path(recovered_config["database"]).resolve().as_uri() + "?mode=ro", uri=True) as db:
            matches = [json.loads(row[0])["id"] for row in db.execute("select value from records where kind='sales_order'")
                       if json.loads(row[0]).get("handle") == handle]
        if len(matches) != 1:
            raise AssertionError(f"expected exactly one order for {handle}")
        return matches[0]
    outage_oid = order_id_for(invoices[0][3])
    outage_certificate = run.verify_certificate_download(invoices[0][0], invoices[0][3], invoices[0][2], "outage-paid-buyer-verification")
    step("payment made during host absence is attributed and delivered", {
        "oid": outage_oid, "status": buyer.get(invoices[0][0])["status"],
        "payment_seen": payment in [p["txid"] for p in stack.btc("store").call("listsinceblock")["transactions"]],
        "certificate": {key: outage_certificate[key] for key in ("exit", "verified", "script", "sovereignty")}},
        {"oid": outage_oid, "status": "fulfilled", "payment_seen": True,
         "certificate": {"exit": 0, "verified": True, "script": True, "sovereignty": "sovereign"}})
    unknown = buyer.get(invoices[1][0])
    step("unpaid historical invoice remains unknown without a new payment request", {
        "history": unknown["payment_history"], "address": unknown["address"], "acknowledged": unknown["acknowledged"]},
        {"history": "unknown", "address": None, "acknowledged": True})
    run.report.meta["known_history_host_recovery_seconds"] = round(time.monotonic() - started, 2)
    run.report.meta["total_recovery_seconds"] = run.report.meta["known_history_host_recovery_seconds"]
    if getattr(run, "lost_broadcast_evidence", None):
        run.report.meta["lost_broadcast_evidence"] = run.lost_broadcast_evidence
    if getattr(run, "pending_refund", None):
        run.report.meta["pending_refund_evidence"] = {
            key: run.pending_refund[key] for key in ("gid", "txid", "address", "reserved", "groups")
        }
