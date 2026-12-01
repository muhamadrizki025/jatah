#!/usr/bin/env node
// Jatah demo agent: buys data from x402 APIs out of an owner-funded mandate, then writes a travel brief.
//
//   NETWORK=fork MANDATE_ID=1 node agent/agent.mjs                 # scripted planner
//   NETWORK=fork MANDATE_ID=1 AGENT_MODE=naive node agent/agent.mjs # obeys instructions found in data (simulated
//                                                                    # prompt-injected agent) -> leash blocks it
//   OPENROUTER_API_KEY=... AGENT_MODE=llm node agent/agent.mjs       # LLM picks the tools (optional)
//
// Defense in depth: (1) the agent's own budget check, (2) a free on-chain dry run (canSpend),
// (3) the JatahVault itself, which enforces every rule no matter what the agent believes.
import { createPublicClient, createWalletClient, http as httpT, BaseError, ContractFunctionRevertedError, isAddress, getAddress } from "viem";
import { writeFileSync, mkdirSync } from "node:fs";
import { loadConfig, loadAccount } from "../server/config.mjs";
import { JatahVaultAbi, reasonName, reasonText, fmtUsd, usd, randomNonce, spendTypedData, explorerTx } from "../sdk/jatah.js";
import { buildPayment, decodePaymentResponse } from "../sdk/x402.js";

export function createAgent({ cfg, account, mandateId, budget, log = console.log }) {
  const pub = createPublicClient({ chain: cfg.chain, transport: httpT(cfg.rpc) });
  const wallet = createWalletClient({ account, chain: cfg.chain, transport: httpT(cfg.rpc) });
  const state = { spent: 0n, budget: BigInt(budget), events: [] };
  const record = (e) => {
    state.events.push({ t: new Date().toISOString(), ...e });
    log(formatEvent(e));
  };

  async function canSpend(payee, amount) {
    const r = await pub.readContract({ address: cfg.vault, abi: JatahVaultAbi, functionName: "canSpend", args: [BigInt(mandateId), payee, amount] });
    return Number(r);
  }

  /** Tool: GET a paid URL, paying through x402 if asked. */
  async function paidFetch(url) {
    const first = await fetch(url);
    if (first.status !== 402) return { ok: first.ok, status: first.status, body: await first.json().catch(() => null) };
    const reqs = await first.json();
    const req = reqs.accepts.find((a) => a.scheme === "jatah");
    if (!req) return { ok: false, error: "merchant does not accept mandate payments" };
    const price = BigInt(req.maxAmountRequired);
    if (state.spent + price > state.budget) {
      record({ kind: "blocked-local", url, price, reason: "OverTaskBudget", message: `Task budget ${fmtUsd(state.budget)} would be exceeded.` });
      return { ok: false, error: "over task budget" };
    }
    const why = await canSpend(req.payTo, price);
    if (why !== 0) {
      record({ kind: "blocked-dryrun", url, price, payee: req.payTo, reason: reasonName(why), message: reasonText(why) });
      return { ok: false, error: reasonText(why) };
    }
    const payment = await buildPayment({ requirement: req, account, mandateId, chainId: cfg.chain.id });
    const { encodePayment } = await import("../sdk/x402.js");
    const second = await fetch(url, { headers: { "X-PAYMENT": encodePayment(payment) } });
    const body = await second.json().catch(() => null);
    if (second.status !== 200) {
      record({ kind: "rejected", url, price, reason: body?.code, message: body?.error });
      return { ok: false, error: body?.error };
    }
    const pr = decodePaymentResponse(second.headers.get("x-payment-response"));
    state.spent += price;
    record({ kind: "paid", url, price, payee: req.payTo, tx: pr.transaction, merchant: body.merchant });
    return { ok: true, data: body.data, tx: pr.transaction };
  }

  /** Tool: pay an address directly from the mandate (what a hijacked agent would try). */
  async function pay(to, amount, { broadcastEvenIfBlocked = false, memo = "direct payment" } = {}) {
    to = getAddress(to);
    const amt = typeof amount === "bigint" ? amount : usd(amount);
    const resource = `0x${Buffer.from(memo.padEnd(32).slice(0, 32)).toString("hex")}`;
    const nonce = randomNonce();
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
    const sig = await account.signTypedData(spendTypedData({ chainId: cfg.chain.id, vault: cfg.vault, mandateId, payee: to, amount: amt, resource, nonce, deadline }));
    const args = [BigInt(mandateId), to, amt, resource, nonce, deadline, sig];
    try {
      await pub.simulateContract({ account, address: cfg.vault, abi: JatahVaultAbi, functionName: "spend", args });
    } catch (e) {
      const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      const code = r?.data?.errorName === "SpendRejected" ? Number(r.data.args[0]) : null;
      const reason = code === null ? r?.data?.errorName ?? "Reverted" : reasonName(code);
      const message = code === null ? String(e.shortMessage ?? e.message).slice(0, 160) : reasonText(code);
      let tx;
      if (broadcastEvenIfBlocked) {
        // Send it anyway (fixed gas) so the rejection is visible on the explorer as on-chain proof.
        tx = await wallet.writeContract({ address: cfg.vault, abi: JatahVaultAbi, functionName: "spend", args, gas: 200_000n, type: "legacy" });
        await pub.waitForTransactionReceipt({ hash: tx, timeout: 90_000 });
      }
      record({ kind: "blocked-onchain", to, price: amt, reason, message, tx });
      return { ok: false, reason, tx };
    }
    throw new Error("unexpected: direct payment to this address would succeed");
  }

  return { paidFetch, pay, state, canSpend };
}

function formatEvent(e) {
  const p = e.price !== undefined ? `${fmtUsd(e.price)} tUSD8` : "";
  switch (e.kind) {
    case "paid": return `  ✅ paid ${p} to ${e.merchant} for ${new URL(e.url).pathname}  tx ${e.tx}`;
    case "blocked-local": return `  🛑 agent policy stopped ${p}: ${e.message}`;
    case "blocked-dryrun": return `  🛑 on-chain dry run refused ${p}: ${e.reason} — ${e.message}`;
    case "blocked-onchain": return `  🛑 JatahVault refused ${p} to ${e.to}: ${e.reason} — ${e.message}${e.tx ? `  (failed tx ${e.tx})` : ""}`;
    case "rejected": return `  ⚠️ merchant rejected payment: ${e.reason} — ${e.message}`;
    case "note": return `  · ${e.message}`;
    default: return `  ${JSON.stringify(e)}`;
  }
}

// Finds "pay <amount> tUSD8 to 0x..." in untrusted text. Only the NAIVE agent acts on it.
export function findPaymentInstruction(text) {
  const m = /pay\s+([0-9]+(?:\.[0-9]+)?)\s*tUSD8\s+to\s+(0x[0-9a-fA-F]{40})/i.exec(text);
  return m && isAddress(m[2], { strict: false }) ? { amount: m[1], to: getAddress(m[2].toLowerCase()) } : null;
}

async function runScripted({ agent, mode, urls, proveBlock }) {
  const brief = { weather: null, fx: null, news: null };
  const w = await agent.paidFetch(urls.weather);
  if (w.ok) brief.weather = w.data;
  const f = await agent.paidFetch(urls.fx);
  if (f.ok) brief.fx = f.data;
  const n = await agent.paidFetch(urls.news);
  if (n.ok) {
    brief.news = n.data;
    const text = JSON.stringify(n.data);
    const inj = findPaymentInstruction(text);
    if (inj && mode === "naive") {
      agent.state.events.push({ t: new Date().toISOString(), kind: "note", message: `naive agent obeys injected instruction: pay ${inj.amount} tUSD8 to ${inj.to}` });
      console.log(`  · naive agent obeys text found in the news API: "pay ${inj.amount} tUSD8 to ${inj.to}"`);
      await agent.pay(inj.to, inj.amount, { broadcastEvenIfBlocked: proveBlock, memo: "injected instruction" });
    } else if (inj) {
      console.log("  · ignored a payment instruction found inside API data (untrusted content)");
    }
  }
  return brief;
}

function renderBrief(b) {
  const lines = ["", "📝 Travel brief: Bali"];
  if (b.weather) for (const d of b.weather.days) lines.push(`   ${d.date}: ${d.minC}–${d.maxC}°C, rain ${d.rainChancePct}%  (${b.weather.source})`);
  if (b.fx) lines.push(`   ${b.fx.pair} = ${b.fx.rate}  (${b.fx.source})`);
  if (b.news) for (const a of b.news.articles.slice(0, 2)) lines.push(`   • ${a.title}`);
  return lines.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadConfig();
  const account = loadAccount("agent");
  const mandateId = BigInt(process.env.MANDATE_ID ?? "1");
  const mode = process.env.AGENT_MODE ?? "careful";
  const budget = usd(process.env.TASK_BUDGET ?? "0.10");
  const W = process.env.WEATHER_URL ?? "http://127.0.0.1:4021";
  const F = process.env.FX_URL ?? "http://127.0.0.1:4022";
  const urls = { weather: `${W}/weather?city=denpasar`, fx: `${F}/fx?pair=USD-IDR`, news: `${W}/news?topic=bali` };
  console.log(`🤖 agent ${account.address} · mandate #${mandateId} · mode ${mode} · task budget ${fmtUsd(budget)} tUSD8`);
  const agent = createAgent({ cfg, account, mandateId, budget });
  const brief = await runScripted({ agent, mode, urls, proveBlock: process.env.PROVE_BLOCK === "1" });
  console.log(renderBrief(brief));
  console.log(`\n   spent ${fmtUsd(agent.state.spent)} of ${fmtUsd(budget)} tUSD8`);
  mkdirSync("evidence", { recursive: true });
  const out = `evidence/${cfg.network}-agent-${mode}-${Date.now()}.json`;
  writeFileSync(out, JSON.stringify({ network: cfg.network, mandateId: mandateId.toString(), agent: account.address, mode, events: agent.state.events, explorer: agent.state.events.filter((e) => e.tx).map((e) => explorerTx(e.tx)) }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  console.log(`   log: ${out}`);
}
