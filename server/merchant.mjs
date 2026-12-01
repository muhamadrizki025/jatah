#!/usr/bin/env node
// x402 merchant + facilitator for QDay Aevum.
// Serves paid JSON APIs. An unpaid request gets HTTP 402 with payment requirements; a request with a
// valid X-PAYMENT header is settled on Aevum (JatahVault.spend or tUSD8.transferWithAuthorization),
// and the data is returned only after the settlement transaction is confirmed.
//
//   MERCHANT=weather|fx  NETWORK=fork|aevum  PORT=4021  node server/merchant.mjs
import http from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createPublicClient, createWalletClient, http as httpT, parseSignature, BaseError, ContractFunctionRevertedError } from "viem";
import { loadConfig, loadAccount } from "./config.mjs";
import { JatahVaultAbi, erc20Abi, reasonName, reasonText, resourceHash, fmtUsd, usd, getLogsChunked } from "../sdk/jatah.js";
import { paymentRequired, decodePayment, encodePaymentResponse } from "../sdk/x402.js";
import { CATALOG } from "./catalog.mjs";

const cfg = loadConfig();
const merchantId = process.env.MERCHANT ?? "weather";
const shop = CATALOG[merchantId];
if (!shop) throw new Error(`unknown MERCHANT ${merchantId}`);
const port = Number(process.env.PORT ?? shop.port);
const account = loadAccount(shop.keyName);
const publicClient = createPublicClient({ chain: cfg.chain, transport: httpT(cfg.rpc) });
const wallet = createWalletClient({ account, chain: cfg.chain, transport: httpT(cfg.rpc) });
const baseUrl = process.env.PUBLIC_URL ?? `http://127.0.0.1:${port}`;

mkdirSync("evidence", { recursive: true });
const logFile = `evidence/${cfg.network}-merchant-${merchantId}.jsonl`;
const log = (o) => {
  const line = { t: new Date().toISOString(), merchant: merchantId, ...o };
  appendFileSync(logFile, JSON.stringify(line) + "\n");
  console.log(`[${merchantId}] ${o.event}${o.tx ? " " + o.tx : ""}${o.reason ? " " + o.reason : ""}`);
};

// quoteId -> { url, method, price, expires, state: "open" | "settling" | "paid" }
const quotes = new Map();
const QUOTE_TTL_MS = 120_000;

// One relayer key => serialize sends so nonces never collide.
let queue = Promise.resolve();
const serial = (fn) => {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
};

function decodeRevert(err) {
  if (err instanceof BaseError) {
    const r = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (r?.data?.errorName === "SpendRejected") {
      const code = Number(r.data.args[0]);
      return { code: reasonName(code), message: reasonText(code) };
    }
    if (r?.data?.errorName) return { code: r.data.errorName, message: r.data.errorName };
    if (r?.reason) return { code: "Reverted", message: r.reason };
  }
  return { code: "Error", message: (err?.shortMessage ?? err?.message ?? String(err)).slice(0, 200) };
}

async function sendWithRetry(request, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const hash = await wallet.writeContract({ ...request, type: "legacy" });
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 90_000, pollingInterval: 1_000, retryCount: 10 });
      return { hash, receipt };
    } catch (e) {
      lastErr = e;
      const msg = String(e?.message ?? e).toLowerCase();
      const transient = /nonce too low|replacement|timeout|timed out|fetch failed|econnreset|503|502|429/.test(msg);
      if (!transient) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

async function findPriorSpend(id, payee, nonce, amount, resource) {
  const head = await publicClient.getBlockNumber();
  const from = BigInt(Math.max(Number(cfg.deployBlock), Number(head) - 3000));
  const logs = await getLogsChunked(publicClient, { address: cfg.vault, abi: JatahVaultAbi, eventName: "Spent", args: { id, payee } }, { fromBlock: from, toBlock: head });
  const hit = logs.find((l) => l.args.nonce === nonce && l.args.amount === amount && l.args.resource === resource);
  if (!hit) return null;
  return { hash: hit.transactionHash, receipt: await publicClient.getTransactionReceipt({ hash: hit.transactionHash }) };
}

async function settle(payment, quote) {
  const p = payment.payload;
  if (payment.scheme === "jatah") {
    if (p.payee.toLowerCase() !== account.address.toLowerCase()) throw { status: 402, code: "WrongPayee", message: "Payment is for a different merchant." };
    if (BigInt(p.amount) < quote.price) throw { status: 402, code: "Underpaid", message: `Price is ${fmtUsd(quote.price)} tUSD8.` };
    if (p.resource !== resourceHash(quote.method, quote.url, p.quoteId)) throw { status: 402, code: "WrongResource", message: "Signature is for a different request." };
    if (p.vault.toLowerCase() !== cfg.vault.toLowerCase()) throw { status: 402, code: "WrongVault", message: "Unknown vault." };
    const args = [BigInt(p.mandateId), p.payee, BigInt(p.amount), p.resource, p.nonce, BigInt(p.deadline), p.signature];
    try {
      const { request } = await publicClient.simulateContract({ account, address: cfg.vault, abi: JatahVaultAbi, functionName: "spend", args });
      return await sendWithRetry(request);
    } catch (e) {
      // Idempotency: if someone else (or an earlier attempt of ours) already landed this exact signed
      // Spend, the money is with us. Find that settlement instead of failing the buyer.
      if (decodeRevert(e).code !== "NonceUsed") throw e;
      const prior = await findPriorSpend(BigInt(p.mandateId), p.payee, p.nonce, BigInt(p.amount), p.resource);
      if (!prior) throw e;
      log({ event: "already-settled", tx: prior.hash });
      return prior;
    }
  }
  if (payment.scheme === "exact") {
    const a = p.authorization;
    if (a.to.toLowerCase() !== account.address.toLowerCase()) throw { status: 402, code: "WrongPayee", message: "Payment is for a different merchant." };
    if (BigInt(a.value) < quote.price) throw { status: 402, code: "Underpaid", message: `Price is ${fmtUsd(quote.price)} tUSD8.` };
    if (a.nonce !== resourceHash(quote.method, quote.url, p.quoteId)) throw { status: 402, code: "WrongResource", message: "Authorization is for a different request." };
    const { r, s, v, yParity } = parseSignature(p.signature);
    const args = [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, Number(v ?? 27n + BigInt(yParity)), r, s];
    const { request } = await publicClient.simulateContract({ account, address: cfg.token, abi: erc20Abi, functionName: "transferWithAuthorization", args });
    return sendWithRetry(request);
  }
  throw { status: 402, code: "UnsupportedScheme", message: `Scheme ${payment.scheme} is not supported.` };
}

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-expose-headers": "X-PAYMENT-RESPONSE", ...headers });
  res.end(JSON.stringify(body, null, 2));
};

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "X-PAYMENT, content-type" });
      return res.end();
    }
    const u = new URL(req.url, baseUrl);
    if (u.pathname === "/" || u.pathname === "/.well-known/x402") {
      return send(res, 200, {
        merchant: shop.name,
        payTo: account.address,
        network: cfg.network,
        vault: cfg.vault,
        routes: Object.entries(shop.routes).map(([path, r]) => ({ path, price: fmtUsd(usd(r.price)) + " tUSD8", description: r.description })),
      });
    }
    const route = shop.routes[u.pathname];
    if (!route) return send(res, 404, { error: "not found" });
    const url = `${baseUrl}${u.pathname}${u.search}`;
    const price = usd(route.price);
    const header = req.headers["x-payment"];

    if (!header) {
      const quoteId = randomUUID();
      quotes.set(quoteId, { url, method: req.method, price, expires: Date.now() + QUOTE_TTL_MS, state: "open" });
      log({ event: "quote", path: u.pathname, price: route.price, quoteId });
      return send(res, 402, paymentRequired({ url, method: req.method, price, payTo: account.address, asset: cfg.token, vault: cfg.vault, chainId: cfg.chain.id, description: route.description, quoteId }));
    }

    let payment;
    try {
      payment = decodePayment(String(header));
    } catch {
      return send(res, 400, { error: "X-PAYMENT is not valid base64 JSON" });
    }
    const quoteId = payment?.payload?.quoteId;
    const quote = quotes.get(quoteId);
    if (!quote || quote.url !== url) return send(res, 402, { error: "Unknown or mismatched quote. Request the resource again for a fresh quote.", code: "UnknownQuote" });
    if (quote.state === "paid") return send(res, 409, { error: "This quote was already paid.", code: "AlreadyPaid" });
    if (quote.state === "settling") return send(res, 409, { error: "This quote is being settled.", code: "Settling" });
    if (Date.now() > quote.expires) return send(res, 402, { error: "Quote expired. Request a fresh one.", code: "QuoteExpired" });

    quote.state = "settling";
    let settled;
    try {
      settled = await serial(() => settle(payment, quote));
    } catch (e) {
      quote.state = "open";
      const why = e?.status ? e : decodeRevert(e);
      log({ event: "rejected", path: u.pathname, scheme: payment.scheme, reason: why.code, message: why.message });
      return send(res, 402, { error: why.message, code: why.code, x402Version: 1 });
    }
    if (settled.receipt.status !== "success") {
      quote.state = "open";
      log({ event: "reverted", tx: settled.hash });
      return send(res, 402, { error: "Settlement reverted on-chain.", code: "Reverted", transaction: settled.hash });
    }
    quote.state = "paid";
    log({ event: "settled", path: u.pathname, scheme: payment.scheme, amount: quote.price.toString(), tx: settled.hash, block: settled.receipt.blockNumber.toString(), payer: payment.scheme === "jatah" ? `mandate#${payment.payload.mandateId}` : payment.payload.authorization.from });
    const data = await route.handler(u.searchParams);
    return send(res, 200, { merchant: shop.name, data }, {
      "X-PAYMENT-RESPONSE": encodePaymentResponse({ success: true, transaction: settled.hash, network: cfg.network, blockNumber: settled.receipt.blockNumber.toString() }),
    });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: "internal error" });
  }
});

server.listen(port, process.env.HOST ?? "127.0.0.1", () => {
  console.log(`[${merchantId}] ${shop.name} on ${baseUrl}  payTo=${account.address}  network=${cfg.network}`);
});

// tidy expired quotes
setInterval(() => {
  const now = Date.now();
  for (const [k, q] of quotes) if (q.state !== "settling" && now > q.expires + 60_000) quotes.delete(k);
}, 30_000).unref();
