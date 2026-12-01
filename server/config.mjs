// Loads the network, deployed addresses and test keys. Keys are read from files, never from argv or logs.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { chains } from "../sdk/jatah.js";

export function loadConfig(network = process.env.NETWORK ?? "fork") {
  const chain = chains[network];
  if (!chain) throw new Error(`NETWORK must be one of ${Object.keys(chains).join(", ")}`);
  const file = `deployments/${network}.json`;
  if (!existsSync(file)) throw new Error(`${file} not found: deploy first (see README)`);
  const d = JSON.parse(readFileSync(file, "utf8"));
  return { network, chain, rpc: process.env.RPC_URL ?? chain.rpcUrls.default.http[0], ...d };
}

/** Reads `<JATAH_KEYS_DIR>/<name>.key` (default ./.keys). Use fresh TEST wallets only. */
export function loadAccount(name) {
  const dir = process.env.JATAH_KEYS_DIR ?? ".keys";
  const p = join(dir, `${name}.key`);
  if (!existsSync(p)) throw new Error(`missing key file ${p} (create test keys with: node scripts/new-keys.mjs)`);
  const key = readFileSync(p, "utf8").trim();
  return privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
}
