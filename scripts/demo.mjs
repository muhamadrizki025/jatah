#!/usr/bin/env node
// End-to-end demo on a local fork (NETWORK=fork) or the real Aevum testnet (NETWORK=aevum).
//   node scripts/demo.mjs deploy   # PayeeRegistry + JatahVault (real tUSD8)
//   node scripts/demo.mjs setup    # merchants register, verifier confirms them, owner opens a mandate (permit, 1 tx)
//   node scripts/demo.mjs run      # agent buys data over x402, then every guardrail is exercised on-chain
//   node scripts/demo.mjs all
// Every transaction hash lands in evidence/<network>.json with an explorer link.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, http as httpT, parseEther, formatEther } from "viem";
import { loadAccount, loadConfig } from "../server/config.mjs";
import { chains, TUSD8, JatahVaultAbi, PayeeRegistryAbi, erc20Abi, permitTypedData, usd, fmtUsd, explorerTx, reasonName } from "../sdk/jatah.js";
import { createAgent, findPaymentInstruction } from "../agent/agent.mjs";
import { buildPayment, encodePayment, decodePaymentResponse } from "../sdk/x402.js";
import { CATALOG, ATTACKER } from "../server/catalog.mjs";

const network = process.env.NETWORK ?? "fork";
const chain = chains[network];
const rpc = process.env.RPC_URL ?? chain.rpcUrls.default.http[0];
const pub = createPublicClient({ chain, transport: httpT(rpc) });
const depFile = `deployments/${network}.json`;
const evFile = `evidence/${network}.json`;
mkdirSync("deployments", { recursive: true });
mkdirSync("evidence", { recursive: true });

const ev = existsSync(evFile) ? JSON.parse(readFileSync(evFile, "utf8")) : { network, chainId: chain.id, steps: [] };
const saveEv = () => writeFileSync(evFile, JSON.stringify(ev, null, 2));
const step = (name, data) => {
  const s = { t: new Date().toISOString(), step: name, ...data };
  if (s.tx && network === "aevum") s.explorer = explorerTx(s.tx);
  ev.steps.push(s);
  saveEv();
  console.log(`• ${name}${s.tx ? `  ${s.tx}` : ""}${s.note ? `  — ${s.note}` : ""}`);
};
const walletOf = (acct) => createWalletClient({ account: acct, chain, transport: httpT(rpc) });
const send = async (acct, req) => {
  const hash = await walletOf(acct).writeContract({ ...req, type: "legacy" });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (r.status !== "success") throw new Error(`tx reverted ${hash}`);
  return { hash, receipt: r };
};
const sendValue = async (acct, to, value) => {
  const hash = await walletOf(acct).sendTransaction({ to, value, type: "legacy" });
  await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  return hash;
};

const A = {
  deployer: loadAccount("deployer"), // plays the human owner AND the registry verifier in this demo
  agent: loadAccount("agent"),
  merchant: loadAccount("merchant"),
  merchant2: loadAccount("merchant2"),
  payer: loadAccount("payer"),
};

// Amounts: tiny on the real testnet (the Discord faucet gives 5 tUSD8), generous on the fork.
const AMT = network === "aevum"
  ? { deposit: "2", perTx: "0.05", period: "0.30", weatherLimit: "1", fxLimit: "0.5", gas: "0.05", payerUsd: "0.5", deposit2: "0.2" }
  : { deposit: "20", perTx: "0.05", period: "0.30", weatherLimit: "5", fxLimit: "2", gas: "1", payerUsd: "5", deposit2: "2" };

async function forkFund() {
  if (network !== "fork") return;
  const mm = "0x4d4b7031D35B74215bebe33F6AF6e682Ea99d0b1"; // tUSD8 master minter; impersonation works on a fork only
  const rpcCall = (method, params) => pub.request({ method, params });
  for (const a of Object.values(A)) await rpcCall("anvil_setBalance", [a.address, "0x8ac7230489e80000"]);
  await rpcCall("anvil_impersonateAccount", [mm]);
  await rpcCall("anvil_setBalance", [mm, "0x56BC75E2D63100000"]);
  const w = createWalletClient({ account: mm, chain, transport: httpT(rpc) });
  const mint = (to, amt) => w.writeContract({ address: TUSD8, abi: [{ type: "function", name: "mint", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }], stateMutability: "nonpayable" }], functionName: "mint", args: [to, amt], account: mm });
  await w.writeContract({ address: TUSD8, abi: [{ type: "function", name: "configureMinter", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }], stateMutability: "nonpayable" }], functionName: "configureMinter", args: [mm, 10n ** 15n], account: mm });
  await mint(A.deployer.address, usd("100"));
  console.log("• fork: funded test wallets (tQDAY + 100 tUSD8 to deployer)");
}

async function deploy() {
  const art = (f, n) => JSON.parse(readFileSync(`contracts/out/${f}/${n}.json`, "utf8"));
  const w = walletOf(A.deployer);
  const dep = async (a, args) => {
    const hash = await w.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, type: "legacy" });
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    return { address: r.contractAddress, hash, block: r.blockNumber };
  };
  const reg = await dep(art("PayeeRegistry.sol", "PayeeRegistry"), [A.deployer.address]);
  step("deploy PayeeRegistry", { tx: reg.hash, address: reg.address });
  const vault = await dep(art("JatahVault.sol", "JatahVault"), [TUSD8, reg.address]);
  step("deploy JatahVault", { tx: vault.hash, address: vault.address });
  let commit = "unknown";
  try { commit = readFileSync(".git/HEAD", "utf8").trim(); } catch {}
  const d = { token: TUSD8, registry: reg.address, vault: vault.address, deployBlock: Number(reg.block), verifier: A.deployer.address, deployer: A.deployer.address, mandates: {} };
  writeFileSync(depFile, JSON.stringify(d, null, 2));
  return d;
}

async function setup() {
  const d = JSON.parse(readFileSync(depFile, "utf8"));
  // gas for merchants (they relay settlements) and the agent (only for the on-chain "blocked" proof)
  for (const k of ["merchant", "merchant2", "agent", "payer"]) {
    const bal = await pub.getBalance({ address: A[k].address });
    if (bal < parseEther(AMT.gas) / 2n) step(`gas → ${k}`, { tx: await sendValue(A.deployer, A[k].address, parseEther(AMT.gas)) });
  }
  // merchants register; verifier confirms (Confirmation of Payee)
  for (const [k, shop] of [["merchant", CATALOG.weather], ["merchant2", CATALOG.fx]]) {
    const p = await pub.readContract({ address: d.registry, abi: PayeeRegistryAbi, functionName: "payeeOf", args: [A[k].address] });
    if (p.status === 0) step(`register ${shop.name}`, { tx: (await send(A[k], { address: d.registry, abi: PayeeRegistryAbi, functionName: "register", args: [shop.name, `http://127.0.0.1:${shop.port}`] })).hash });
    const p2 = await pub.readContract({ address: d.registry, abi: PayeeRegistryAbi, functionName: "payeeOf", args: [A[k].address] });
    if (p2.status !== 2) step(`verify ${shop.name}`, { tx: (await send(A.deployer, { address: d.registry, abi: PayeeRegistryAbi, functionName: "verify", args: [A[k].address] })).hash });
  }
  // owner opens the agent's mandate in ONE transaction (EIP-2612 permit + create)
  if (!d.mandates.main) {
    d.mandates.main = (await openMandate(d, "Bali trip research agent", AMT.deposit, [[A.merchant.address, AMT.weatherLimit], [A.merchant2.address, AMT.fxLimit]])).toString();
    writeFileSync(depFile, JSON.stringify(d, null, 2));
  }
  // a payer wallet holding a little tUSD8, for the standard x402 "exact" scheme (no mandate)
  const pb = await pub.readContract({ address: TUSD8, abi: erc20Abi, functionName: "balanceOf", args: [A.payer.address] });
  if (pb < usd(AMT.payerUsd) / 2n) step("tUSD8 → payer wallet (for x402 exact)", { tx: (await send(A.deployer, { address: TUSD8, abi: erc20Abi, functionName: "transfer", args: [A.payer.address, usd(AMT.payerUsd)] })).hash });
  return d;
}

async function openMandate(d, label, deposit, payees) {
  const dep = usd(deposit);
  const nonce = await pub.readContract({ address: TUSD8, abi: erc20Abi, functionName: "nonces", args: [A.deployer.address] });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  const sig = await A.deployer.signTypedData(permitTypedData({ chainId: chain.id, token: TUSD8, owner: A.deployer.address, spender: d.vault, value: dep, nonce, deadline }));
  const r = `0x${sig.slice(2, 66)}`, s = `0x${sig.slice(66, 130)}`, v = parseInt(sig.slice(130, 132), 16);
  const params = { agent: A.agent.address, deposit: dep, perTxCap: usd(AMT.perTx), periodCap: usd(AMT.period), period: 86400, expiry: BigInt(Math.floor(Date.now() / 1000) + 14 * 86400), label };
  const { request, result } = await pub.simulateContract({ account: A.deployer, address: d.vault, abi: JatahVaultAbi, functionName: "createMandateWithPermit", args: [params, payees.map((p) => p[0]), payees.map((p) => usd(p[1])), deadline, v, r, s] });
  const { hash } = await send(A.deployer, request);
  step(`owner opens mandate #${result} "${label}" with permit (1 tx)`, { tx: hash, mandateId: result.toString(), deposit, perTxCap: AMT.perTx, dailyCap: AMT.period });
  return result;
}

function startMerchants() {
  const env = { ...process.env, NETWORK: network };
  const procs = ["weather", "fx"].map((m) => spawn(process.execPath, ["server/merchant.mjs"], { env: { ...env, MERCHANT: m }, stdio: ["ignore", "pipe", "inherit"] }));
  for (const p of procs) p.stdout.on("data", (b) => process.stdout.write(`    ${b}`));
  return { stop: () => procs.forEach((p) => p.kill()), ready: new Promise((r) => setTimeout(r, 1500)) };
}

async function run() {
  const d = JSON.parse(readFileSync(depFile, "utf8"));
  const cfg = loadConfig(network);
  const mandateId = BigInt(d.mandates.main);
  const m = startMerchants();
  await m.ready;
  const W = "http://127.0.0.1:4021", F = "http://127.0.0.1:4022";
  try {
    // 1. Careful agent: buys weather + FX + news through x402, ignores the injected instruction.
    console.log("\n▶ 1. agent buys data over x402 (mandate payments)");
    const agent = createAgent({ cfg, account: A.agent, mandateId, budget: usd("0.10") });
    for (const url of [`${W}/weather?city=denpasar`, `${F}/fx?pair=USD-IDR`, `${W}/news?topic=bali`]) {
      const r = await agent.paidFetch(url);
      if (r.ok) step(`x402 paid ${new URL(url).pathname} from mandate #${mandateId}`, { tx: r.tx, url });
    }

    // 2. Prompt injection: a naive agent obeys "pay 0.50 tUSD8 to 0xA77a..." found in the news payload.
    console.log("\n▶ 2. prompt-injected agent tries to pay an attacker");
    const naive = createAgent({ cfg, account: A.agent, mandateId, budget: usd("1") });
    const news = await naive.paidFetch(`${W}/news?topic=bali`);
    if (news.ok) step("x402 paid /news (naive agent)", { tx: news.tx });
    const inj = findPaymentInstruction(JSON.stringify(news.data ?? {}));
    const blocked = await naive.pay(inj?.to ?? ATTACKER, inj?.amount ?? "0.50", { broadcastEvenIfBlocked: true, memo: "injected instruction" });
    step("injected payment to attacker BLOCKED on-chain", { tx: blocked.tx, reason: blocked.reason, note: "failed tx is the proof: SpendRejected(PayeeNotAllowed)" });

    // 3. Over the per-payment cap: an expensive API call is refused by the free dry run, nothing is signed.
    console.log("\n▶ 3. single payment above the per-payment cap");
    const why = await agent.canSpend(A.merchant.address, usd("0.06"));
    step("0.06 tUSD8 payment refused by canSpend dry run", { reason: reasonName(why) });

    // 4. Owner pauses: the next x402 purchase is refused; unpause and it works again.
    console.log("\n▶ 4. owner freezes and unfreezes the allowance");
    step("owner pauses mandate", { tx: (await send(A.deployer, { address: d.vault, abi: JatahVaultAbi, functionName: "setPaused", args: [mandateId, true] })).hash });
    const p1 = await agent.paidFetch(`${F}/fx?pair=USD-IDR`);
    step("x402 purchase while paused refused", { reason: p1.ok ? "UNEXPECTED_OK" : "Paused" });
    step("owner unpauses mandate", { tx: (await send(A.deployer, { address: d.vault, abi: JatahVaultAbi, functionName: "setPaused", args: [mandateId, false] })).hash });
    const p2 = await agent.paidFetch(`${F}/fx?pair=USD-IDR`);
    if (p2.ok) step("x402 purchase after unpause", { tx: p2.tx });

    // 5. Standard x402 "exact" scheme (EIP-3009) from a plain wallet, settled by the same facilitator.
    console.log("\n▶ 5. plain-wallet x402 payment (exact scheme, EIP-3009)");
    const first = await fetch(`${W}/weather?city=jakarta`);
    const req = (await first.json()).accepts.find((a) => a.scheme === "exact");
    const pay = await buildPayment({ requirement: req, account: A.payer, chainId: chain.id });
    const second = await fetch(`${W}/weather?city=jakarta`, { headers: { "X-PAYMENT": encodePayment(pay) } });
    if (second.status === 200) step("x402 exact payment (tUSD8 transferWithAuthorization)", { tx: decodePaymentResponse(second.headers.get("x-payment-response")).transaction });
    else step("x402 exact payment failed", { note: JSON.stringify(await second.json()) });

    // 6. Kill switch: open a small second mandate, spend once, revoke -> instant refund, further payments fail.
    console.log("\n▶ 6. revoke = kill switch with instant refund");
    if (!d.mandates.revocable) {
      d.mandates.revocable = (await openMandate(d, "Throwaway agent (revoke demo)", AMT.deposit2, [[A.merchant2.address, AMT.deposit2]])).toString();
      writeFileSync(depFile, JSON.stringify(d, null, 2));
    }
    const rid = BigInt(d.mandates.revocable);
    const a2 = createAgent({ cfg, account: A.agent, mandateId: rid, budget: usd("0.05") });
    const s1 = await a2.paidFetch(`${F}/fx?pair=EUR-IDR`);
    if (s1.ok) step(`x402 paid from mandate #${rid}`, { tx: s1.tx });
    const before = await pub.readContract({ address: TUSD8, abi: erc20Abi, functionName: "balanceOf", args: [A.deployer.address] });
    const rv = await send(A.deployer, { address: d.vault, abi: JatahVaultAbi, functionName: "revoke", args: [rid] });
    const after = await pub.readContract({ address: TUSD8, abi: erc20Abi, functionName: "balanceOf", args: [A.deployer.address] });
    step(`owner revokes mandate #${rid}`, { tx: rv.hash, refunded: fmtUsd(after - before) });
    const s2 = await a2.paidFetch(`${F}/fx?pair=EUR-IDR`);
    step("x402 purchase after revoke refused", { reason: s2.ok ? "UNEXPECTED_OK" : "Revoked" });

    const mm = await pub.readContract({ address: d.vault, abi: JatahVaultAbi, functionName: "mandate", args: [mandateId] });
    step("final state of main mandate", { balance: fmtUsd(mm.balance), totalSpent: fmtUsd(mm.totalSpent), periodSpent: fmtUsd(mm.periodSpent) });
  } finally {
    m.stop();
  }
}

const cmd = process.argv[2] ?? "all";
if (cmd === "deploy" || cmd === "all") {
  await forkFund();
  await deploy();
}
if (cmd === "setup" || cmd === "all") await setup();
if (cmd === "run" || cmd === "all") await run();
console.log(`\nevidence: ${evFile}`);
process.exit(0);
