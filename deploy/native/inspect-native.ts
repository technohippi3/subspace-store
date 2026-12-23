#!/usr/bin/env node
/** Read public identity facts for explicit existing-wallet profile inputs. */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { requireCondition } from "./common.ts";
import { rpc } from "./host-preflight.ts";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(
      "Usage: inspect-native.ts --core-url <url> --core-cookie <path> --payment-wallet <name> --spaced-url <url> --spaced-cookie <path> --operator-wallet <name>\n",
    );
    return;
  }
  try {
    const requiredFlags = [
      "core-url",
      "core-cookie",
      "payment-wallet",
      "spaced-url",
      "spaced-cookie",
      "operator-wallet",
    ] as const;
    const args: Record<string, string> = {};
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i]!;
      if (flag.startsWith("--") && argv[i + 1] !== undefined) {
        args[flag.slice(2)] = argv[++i]!;
      } else {
        throw Error("invalid arguments");
      }
    }
    requireCondition(requiredFlags.every(k => typeof args[k] === "string" && args[k]!.length > 0));

    const coreUrl = args["core-url"]!;
    const coreCookie = args["core-cookie"]!;
    const paymentWallet = args["payment-wallet"]!;
    const spacedUrl = args["spaced-url"]!;
    const spacedCookie = args["spaced-cookie"]!;
    const operatorWallet = args["operator-wallet"]!;

    const chain = await rpc(coreUrl, coreCookie, "getblockchaininfo");
    requireCondition(chain?.chain === "main" || chain?.chain === "regtest");

    const wallet = await rpc(coreUrl, coreCookie, "getwalletinfo", undefined, paymentWallet);
    requireCondition(
      wallet?.walletname === paymentWallet && wallet?.descriptors === true && wallet?.scanning === false,
      "explicit-wallet-not-ready",
    );

    const reply = await rpc(coreUrl, coreCookie, "listdescriptors", [false], paymentWallet);
    const values = Array.isArray(reply?.descriptors) ? reply.descriptors.map((r: any) => r?.desc) : [];
    requireCondition(
      values.length >= 1 &&
        values.length <= 1000 &&
        new Set(values).size === values.length &&
        values.every(
          (v: unknown) =>
            typeof v === "string" &&
            v.length >= 1 &&
            v.length <= 16384 &&
            [...v].every(c => {
              const code = c.codePointAt(0)!;
              return code >= 32 && code <= 126;
            }),
        ),
    );

    const genesis = await rpc(coreUrl, coreCookie, "getblockhash", [0]);
    const operator = await rpc(spacedUrl, spacedCookie, "walletgetinfo", [operatorWallet]);
    const descriptorHash = createHash("sha256").update(JSON.stringify([...values].sort()), "utf8").digest("hex");

    process.stdout.write(
      JSON.stringify({
        network: chain.chain === "main" ? "mainnet" : "regtest",
        core: {
          url: coreUrl,
          cookiePath: coreCookie,
          wallet: paymentWallet,
          genesis,
          descriptorHash,
        },
        spaced: {
          url: spacedUrl,
          cookiePath: spacedCookie,
          operatorWallet,
        },
        readOnly: true,
        operatorWalletHeight: operator?.tip ?? null,
      }) + "\n",
    );
  } catch {
    process.stdout.write(JSON.stringify({ readOnly: true, ready: false, code: "existing-wallet-identity-unavailable" }) + "\n");
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
