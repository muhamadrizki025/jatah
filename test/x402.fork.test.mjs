// x402 edge cases against a running local fork of Aevum (skips when the fork or its deployment is missing).
//   anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --chain-id 440050 --port 8555
//   NETWORK=fork npm run demo -- deploy && NETWORK=fork npm run demo -- setup
//   JATAH_KEYS_DIR=... node --test test/x402.fork.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, http } from "viem";
import { aevumFork, JatahVaultAbi, usd } from "../sdk/jatah.js";
import { buildPayment, encodePayment, decodePaymentResponse } from "../sdk/x402.js";
import { loadAccount } from "../server/config.mjs";

const dep = existsSync("deployments/fork.json") ? JSON.parse(readFileSync("deployments/fork.json", "utf8")) : null;
let up = false;
try {
  up = dep && (await fetch("http://127.0.0.1:8555", { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' })).ok;
} catch {}
const skip = !up && "local fork not running";

const W = "http://127.0.0.1:4031";
let proc;
const pub = createPublicClient({ chain: aevumFork, transport: http() });

before(async () => {
  if (skip) return;
  proc = spawn(process.execPath, ["server/merchant.mjs"], { env: { ...process.env, NETWORK: "fork", MERCHANT: "weather", PORT: "4031" }, stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 1200));
});
after(() => proc?.kill());

const agent = () => loadAccount("agent");
const quote = async (path = "/weather?city=jakarta") => {
  const r = await fetch(`${W}${path}`);
  assert.equal(r.status, 402);
  const body = await r.json();
  return body.accepts.find((a) => a.scheme === "jatah");
};
const pay = async (path, header) => fetch(`${W}${path}`, { headers: { "X-PAYMENT": encodePayment(header) } });

test("happy path: 402 -> signed Spend -> 200 with tx hash, data only after confirmation", { skip }, async () => {
  const req = await quote();
  const p = await buildPayment({ requirement: req, account: agent(), mandateId: BigInt(dep.mandates.main), chainId: aevumFork.id });
  const r = await pay("/weather?city=jakarta", p);
  assert.equal(r.status, 200);
  const pr = decodePaymentResponse(r.headers.get("x-payment-response"));
  const rc = await pub.getTransactionReceipt({ hash: pr.transaction });
  assert.equal(rc.status, "success");
  assert.ok((await r.json()).data.city);
});

test("replaying the same X-PAYMENT is refused (409), nothing paid twice", { skip }, async () => {
  const req = await quote();
  const p = await buildPayment({ requirement: req, account: agent(), mandateId: BigInt(dep.mandates.main), chainId: aevumFork.id });
  assert.equal((await pay("/weather?city=jakarta", p)).status, 200);
  const again = await pay("/weather?city=jakarta", p);
  assert.equal(again.status, 409);
});

test("a payment signed for one URL can't buy another", { skip }, async () => {
  const req = await quote("/weather?city=jakarta");
  const p = await buildPayment({ requirement: req, account: agent(), mandateId: BigInt(dep.mandates.main), chainId: aevumFork.id });
  const r = await pay("/weather?city=denpasar", p);
  assert.equal(r.status, 402);
  assert.equal((await r.json()).code, "UnknownQuote");
});

test("underpaying is refused before anything is submitted", { skip }, async () => {
  const req = await quote();
  const cheap = { ...req, maxAmountRequired: "1" };
  const p = await buildPayment({ requirement: cheap, account: agent(), mandateId: BigInt(dep.mandates.main), chainId: aevumFork.id });
  const r = await pay("/weather?city=jakarta", p);
  assert.equal(r.status, 402);
  assert.equal((await r.json()).code, "Underpaid");
});

test("a key that is not the mandate's agent is refused with a clear error", { skip }, async () => {
  const req = await quote();
  const p = await buildPayment({ requirement: req, account: loadAccount("payer"), mandateId: BigInt(dep.mandates.main), chainId: aevumFork.id });
  const r = await pay("/weather?city=jakarta", p);
  assert.equal(r.status, 402);
  assert.equal((await r.json()).code, "BadSignature");
});

test("idempotent settlement: if a third party lands the signed Spend first, the buyer still gets the data", { skip }, async () => {
  const req = await quote();
  const p = await buildPayment({ requirement: req, account: agent(), mandateId: BigInt(dep.mandates.main), chainId: aevumFork.id });
  const x = p.payload;
  // someone copies the payload and submits it directly (front-run)
  const thief = createWalletClient({ account: loadAccount("payer"), chain: aevumFork, transport: http() });
  const h = await thief.writeContract({ address: dep.vault, abi: JatahVaultAbi, functionName: "spend", args: [BigInt(x.mandateId), x.payee, BigInt(x.amount), x.resource, x.nonce, BigInt(x.deadline), x.signature], type: "legacy" });
  await pub.waitForTransactionReceipt({ hash: h });
  const r = await pay("/weather?city=jakarta", p);
  assert.equal(r.status, 200);
  assert.equal(decodePaymentResponse(r.headers.get("x-payment-response")).transaction, h);
});

test("price above the per-payment cap: the vault's reason comes back in plain language", { skip }, async () => {
  const req = await quote();
  const pricey = { ...req, maxAmountRequired: usd("0.06").toString() };
  const p = await buildPayment({ requirement: pricey, account: agent(), mandateId: BigInt(dep.mandates.main), chainId: aevumFork.id });
  const r = await pay("/weather?city=jakarta", p);
  assert.equal(r.status, 402);
  const b = await r.json();
  assert.equal(b.code, "OverPerTxCap");
  assert.match(b.error, /per-payment cap/);
});
