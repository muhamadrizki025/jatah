// Jatah dashboard: reads JatahVault + PayeeRegistry straight from Aevum (no backend) and lets an owner
// open, freeze, top up and revoke allowances from a browser wallet.
import { createPublicClient, createWalletClient, custom, http, getAddress, isAddress, BaseError, ContractFunctionRevertedError, UserRejectedRequestError } from "viem";
import { chains, TUSD8, JatahVaultAbi, PayeeRegistryAbi, erc20Abi, permitTypedData, fmtUsd, usd, reasonText, getLogsChunked, explorerTx, explorerAddr } from "../sdk/jatah.js";

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const networkName = params.get("network") === "fork" ? "fork" : "aevum";
const chain = chains[networkName];
const pub = createPublicClient({ chain, transport: http(chain.rpcUrls.default.http[0]) });
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const link = (href, text) => (networkName === "aevum" ? `<a href="${href}" target="_blank" rel="noopener">${text}</a>` : text);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let D; // deployment {vault, registry, deployBlock}
let account; // connected address
let walletClient;
const payeeNames = new Map();

function toast(msg, kind = "") {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `toast ${kind}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), 6000);
}

function humanError(e) {
  if (e instanceof UserRejectedRequestError || /user rejected|denied/i.test(e?.message ?? "")) return "You cancelled in your wallet. Nothing was sent.";
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    const n = r?.data?.errorName;
    if (n === "SpendRejected") return reasonText(r.data.args[0]);
    const map = {
      NotOwner: "Only the owner of this allowance can do that.",
      MandateClosed: "This allowance was revoked, so it can't be changed any more.",
      BadParams: "Check the numbers: the per-payment cap must be ≤ the daily cap, and expiry must be in the future (max 2 years).",
      ZeroAddress: "An address is missing or zero.",
      LengthMismatch: "Merchant list and limits don't match.",
    };
    if (n && map[n]) return map[n];
    if (/insufficient funds/i.test(e.message)) return "Your wallet needs a little tQDAY for gas (faucet.qday.info).";
    if (/transfer amount exceeds balance|exceeds balance/i.test(e.message)) return "Not enough tUSD8 in your wallet for this deposit.";
    return e.shortMessage ?? e.message;
  }
  return e?.message ?? String(e);
}

async function loadDeployment() {
  if (networkName === "fork") return (await fetch("./deployments/fork.json").then((r) => (r.ok ? r.json() : null)).catch(() => null));
  return fetch("./deployments/aevum.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
}

async function tickNet() {
  try {
    const n = await pub.getBlockNumber();
    $("#net").textContent = `${networkName === "aevum" ? "Aevum testnet" : "Local fork"} · #${n.toLocaleString()}`;
  } catch {
    $("#net").textContent = "RPC unreachable";
  }
}

async function loadRegistry() {
  const count = Number(await pub.readContract({ address: D.registry, abi: PayeeRegistryAbi, functionName: "payeeCount" }));
  const addrs = await Promise.all([...Array(count).keys()].map((i) => pub.readContract({ address: D.registry, abi: PayeeRegistryAbi, functionName: "payeeAt", args: [BigInt(i)] })));
  const infos = await Promise.all(addrs.map((a) => pub.readContract({ address: D.registry, abi: PayeeRegistryAbi, functionName: "payeeOf", args: [a] })));
  const status = ["None", "Pending", "Verified", "Suspended"];
  const chip = { Verified: "chip-ok", Pending: "chip-warn", Suspended: "chip-bad" };
  let verified = 0;
  const rows = addrs.map((a, i) => {
    const p = infos[i];
    const s = status[p.status];
    if (s === "Verified") verified++;
    payeeNames.set(a.toLowerCase(), p.name);
    return { a, p, s };
  });
  $("#s-payees").textContent = verified;
  $("#registry-list").innerHTML = rows.length
    ? rows.map(({ a, p, s }) => `<div class="payee"><div class="name">${esc(p.name)}</div><span class="chip ${chip[s] ?? ""}">${s}</span><span class="mono muted">${link(explorerAddr(a), short(a))}</span><span class="muted">${esc(p.endpoint)}</span></div>`).join("")
    : `<p class="muted">No merchants registered yet.</p>`;
  $("#payee-picks").innerHTML = rows.filter((r) => r.s === "Verified").map(({ a, p }) => `
    <div class="pick"><label class="inline"><input type="checkbox" name="payee" value="${a}" checked /> ${esc(p.name)}</label>
    <span class="muted">limit</span><input type="number" step="0.01" min="0.01" value="0.50" data-limit="${a}" aria-label="Lifetime limit for ${esc(p.name)}" /> <span class="muted">tUSD8</span></div>`).join("") || `<p class="muted">No verified merchants yet.</p>`;
}

async function loadReceipts() {
  const logs = await getLogsChunked(pub, { address: D.vault, abi: JatahVaultAbi, eventName: "Spent" }, { fromBlock: BigInt(D.deployBlock) });
  const created = await getLogsChunked(pub, { address: D.vault, abi: JatahVaultAbi, eventName: "MandateCreated" }, { fromBlock: BigInt(D.deployBlock) });
  const total = logs.reduce((s, l) => s + l.args.amount, 0n);
  $("#s-mandates").textContent = created.length;
  $("#s-spent").innerHTML = `${fmtUsd(total)} <small>tUSD8</small>`;
  $("#s-count").textContent = logs.length;
  const blocks = [...new Set(logs.slice(-25).map((l) => l.blockNumber))];
  const times = new Map(await Promise.all(blocks.map(async (b) => [b, (await pub.getBlock({ blockNumber: b })).timestamp])));
  const tb = $("#receipts-table tbody");
  if (!logs.length) return (tb.innerHTML = `<tr><td colspan="6" class="muted">No agent payments yet. Run <code>npm run demo</code>.</td></tr>`);
  tb.innerHTML = logs.slice(-25).reverse().map((l) => {
    const t = new Date(Number(times.get(l.blockNumber)) * 1000);
    const name = payeeNames.get(l.args.payee.toLowerCase()) ?? short(l.args.payee);
    return `<tr><td>${t.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</td>
      <td><a href="#mandate" data-mid="${l.args.id}">#${l.args.id}</a></td><td>${esc(name)}</td>
      <td class="num"><b>${fmtUsd(l.args.amount)}</b></td><td class="mono muted">${l.args.resource.slice(0, 10)}…</td>
      <td class="mono">${link(explorerTx(l.transactionHash), short(l.transactionHash))}</td></tr>`;
  }).join("");
  tb.querySelectorAll("[data-mid]").forEach((a) => a.addEventListener("click", () => { $("#mid").value = a.dataset.mid; showMandate(); }));
}

const SCEN = [
  [/deploy/, "Setup"], [/gas →|register|verify|tUSD8 → payer/, "Setup"], [/opens mandate #1/, "Setup"],
  [/from mandate #1/, "1 · Agent pays over x402"], [/naive|BLOCKED/, "2 · Prompt injection"], [/per-payment cap|canSpend/, "3 · Per-payment cap"],
  [/paus|unpause/, "4 · Freeze / unfreeze"], [/exact/, "5 · x402 exact (EIP-3009)"], [/mandate #2|revoke/, "6 · Revoke kill switch"], [/final state/, "Result"],
];
async function loadProof() {
  if (networkName !== "aevum") return ($("#proof").style.display = "none");
  const ev = await fetch("./evidence/aevum.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const tb = $("#proof-table tbody");
  if (!ev) return (tb.innerHTML = `<tr><td colspan="4" class="muted">No testnet evidence published yet.</td></tr>`);
  tb.innerHTML = ev.steps.map((s) => {
    const scen = (SCEN.find(([re]) => re.test(s.step)) ?? [0, ""])[1];
    const blocked = /BLOCKED/.test(s.step);
    const refused = /refused/.test(s.step);
    const res = blocked ? `<span class="chip chip-bad">Reverted · ${esc(s.reason ?? "PayeeNotAllowed")}</span>`
      : refused ? `<span class="chip chip-warn">Refused${s.reason ? " · " + esc(s.reason) : ""}</span>`
      : s.step.startsWith("final") ? `<span class="chip">${esc(s.balance)} left · ${esc(s.totalSpent)} spent</span>`
      : s.refunded ? `<span class="chip chip-ok">Refunded ${esc(s.refunded)} tUSD8</span>`
      : s.address ? `<span class="mono">${link(explorerAddr(s.address), short(s.address))}</span>`
      : `<span class="chip chip-ok">Success</span>`;
    return `<tr${blocked ? ' class="row-bad"' : ""}><td>${esc(scen)}</td><td>${esc(s.step)}</td><td>${res}</td><td class="mono">${s.tx ? link(explorerTx(s.tx), short(s.tx)) : "—"}</td></tr>`;
  }).join("");
}

async function showMandate() {
  const id = BigInt($("#mid").value || "1");
  const view = $("#mandate-view");
  try {
    const [m, avail, payees] = await Promise.all([
      pub.readContract({ address: D.vault, abi: JatahVaultAbi, functionName: "mandate", args: [id] }),
      pub.readContract({ address: D.vault, abi: JatahVaultAbi, functionName: "availableNow", args: [id] }),
      pub.readContract({ address: D.vault, abi: JatahVaultAbi, functionName: "payeesOf", args: [id] }),
    ]);
    if (m.owner === "0x0000000000000000000000000000000000000000") return (view.innerHTML = `<p class="muted">Allowance #${id} does not exist.</p>`);
    const ps = await Promise.all(payees.map((p) => pub.readContract({ address: D.vault, abi: JatahVaultAbi, functionName: "payeeState", args: [id, p] })));
    const now = BigInt(Math.floor(Date.now() / 1000));
    const status = m.revoked ? ["Revoked", "chip-bad"] : m.paused ? ["Paused", "chip-warn"] : now > m.expiry ? ["Expired", "chip-bad"] : ["Active", "chip-ok"];
    const windowEnd = m.periodStart + BigInt(m.period);
    const periodSpent = now >= windowEnd ? 0n : m.periodSpent;
    const pct = m.periodCap ? Number((periodSpent * 1000n) / m.periodCap) / 10 : 0;
    const isOwner = account && account.toLowerCase() === m.owner.toLowerCase();
    const days = Number(m.expiry - now) / 86400;
    view.classList.remove("muted");
    view.innerHTML = `
      <div class="m-top"><div><div class="m-title">Allowance #${id}</div><span class="muted">owner ${link(explorerAddr(m.owner), short(m.owner))} · agent ${link(explorerAddr(m.agent), short(m.agent))}</span></div><span class="chip ${status[1]}">${status[0]}</span></div>
      <div class="m-grid">
        <div class="m-cell"><span class="k">Left in vault</span><span class="v">${fmtUsd(m.balance)}</span></div>
        <div class="m-cell"><span class="k">Agent can spend now</span><span class="v">${fmtUsd(avail)}</span></div>
        <div class="m-cell"><span class="k">Max per payment</span><span class="v">${fmtUsd(m.perTxCap)}</span></div>
        <div class="m-cell"><span class="k">Expires</span><span class="v">${days > 0 ? `${days.toFixed(1)} d` : "expired"}</span></div>
      </div>
      <div><div class="bar"><i style="width:${Math.min(pct, 100)}%"></i></div>
        <div class="bar-label"><span>Spent this period: ${fmtUsd(periodSpent)} of ${fmtUsd(m.periodCap)} tUSD8</span><span>Lifetime: ${fmtUsd(m.totalSpent)} tUSD8</span></div></div>
      <div class="table-wrap"><table class="table"><thead><tr><th>Allowed merchant</th><th class="num">Spent</th><th class="num">Limit</th></tr></thead><tbody>
        ${payees.map((p, i) => `<tr><td>${esc(payeeNames.get(p.toLowerCase()) ?? short(p))} <span class="mono muted">${short(p)}</span></td><td class="num">${fmtUsd(ps[i].spent)}</td><td class="num">${ps[i].limit === 0n ? `<span class="chip chip-bad">removed</span>` : fmtUsd(ps[i].limit)}</td></tr>`).join("") || `<tr><td colspan="3" class="muted">No merchants allowed.</td></tr>`}
      </tbody></table></div>
      ${isOwner && !m.revoked ? `<div class="m-actions">
        <button class="btn btn-ghost btn-sm" data-act="pause">${m.paused ? "Unfreeze" : "Freeze"} payments</button>
        <button class="btn btn-ghost btn-sm" data-act="topup">Top up</button>
        <button class="btn btn-danger btn-sm" data-act="revoke">Revoke &amp; refund ${fmtUsd(m.balance)}</button></div>`
        : account ? `<p class="muted">Connected wallet is not the owner, so controls are hidden.</p>` : `<p class="muted">Connect the owner's wallet to manage this allowance.</p>`}`;
    view.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => ownerAction(b.dataset.act, id, m)));
  } catch (e) {
    view.innerHTML = `<p class="muted">Couldn't read allowance #${id}: ${esc(humanError(e))}</p>`;
  }
}

async function ensureWallet() {
  if (!window.ethereum) throw new Error("No browser wallet found. Install MetaMask or Rabby to manage allowances (reading works without one).");
  walletClient = createWalletClient({ chain, transport: custom(window.ethereum) });
  [account] = await walletClient.requestAddresses();
  try {
    await walletClient.switchChain({ id: chain.id });
  } catch {
    await walletClient.addChain({ chain });
    await walletClient.switchChain({ id: chain.id });
  }
  $("#connect").textContent = short(account);
  return account;
}

async function sendTx(req, label) {
  toast(`${label}: confirm in your wallet…`);
  const { request } = await pub.simulateContract({ account, ...req });
  const hash = await walletClient.writeContract({ ...request, account, type: "legacy" });
  toast(`${label}: sent, waiting for Aevum…`);
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (r.status !== "success") throw new Error(`Transaction failed: ${hash}`);
  toast(`${label}: confirmed ✓`, "ok");
  return hash;
}

async function ownerAction(act, id, m) {
  try {
    await ensureWallet();
    if (act === "pause") await sendTx({ address: D.vault, abi: JatahVaultAbi, functionName: "setPaused", args: [id, !m.paused] }, m.paused ? "Unfreeze" : "Freeze");
    if (act === "revoke") {
      if (!confirm(`Revoke allowance #${id}?\n\nThe agent loses all spending power right away and ${fmtUsd(m.balance)} tUSD8 returns to your wallet in the same transaction. This cannot be undone.`)) return;
      await sendTx({ address: D.vault, abi: JatahVaultAbi, functionName: "revoke", args: [id] }, "Revoke");
    }
    if (act === "topup") {
      const amt = prompt("Top up how much tUSD8?", "0.50");
      if (!amt) return;
      const value = usd(amt);
      const allowance = await pub.readContract({ address: TUSD8, abi: erc20Abi, functionName: "allowance", args: [account, D.vault] });
      if (allowance < value) await sendTx({ address: TUSD8, abi: erc20Abi, functionName: "approve", args: [D.vault, value] }, "Approve tUSD8");
      await sendTx({ address: D.vault, abi: JatahVaultAbi, functionName: "topUp", args: [id, value] }, "Top up");
    }
    await Promise.all([showMandate(), loadReceipts()]);
  } catch (e) {
    toast(humanError(e), "bad");
  }
}

function readForm() {
  const f = new FormData($("#create-form"));
  const agent = String(f.get("agent")).trim();
  if (!isAddress(agent)) throw new Error("Agent address is not a valid 0x address.");
  const picks = [...document.querySelectorAll('input[name="payee"]:checked')].map((c) => c.value);
  const limits = picks.map((a) => usd(document.querySelector(`[data-limit="${a}"]`).value || "0"));
  const p = {
    agent: getAddress(agent),
    deposit: usd(f.get("deposit")),
    perTxCap: usd(f.get("perTx")),
    periodCap: usd(f.get("daily")),
    period: 86400,
    expiry: BigInt(Math.floor(Date.now() / 1000) + Number(f.get("days")) * 86400),
    label: String(f.get("label") ?? "").slice(0, 60),
  };
  if (p.perTxCap > p.periodCap) throw new Error("Max per payment can't be bigger than max per day.");
  if (!picks.length) throw new Error("Pick at least one merchant, or the agent can't pay anyone.");
  return { p, picks, limits };
}

function review() {
  try {
    const { p, picks, limits } = readForm();
    $("#create-review").innerHTML = `<div class="box">You lock <b>${fmtUsd(p.deposit)} tUSD8</b> for agent <span class="mono">${short(p.agent)}</span>.<br/>
      It can pay at most <b>${fmtUsd(p.perTxCap)}</b> per request and <b>${fmtUsd(p.periodCap)}</b> per day, until <b>${new Date(Number(p.expiry) * 1000).toLocaleDateString()}</b>,<br/>
      and only to: ${picks.map((a, i) => `<b>${esc(payeeNames.get(a.toLowerCase()) ?? short(a))}</b> (up to ${fmtUsd(limits[i])})`).join(", ")}.<br/>
      You can freeze, top up or revoke (instant refund) at any time.</div>`;
    $("#create-btn").disabled = false;
  } catch (e) {
    $("#create-review").innerHTML = `<div class="box" style="color:var(--bad)">${esc(e.message)}</div>`;
    $("#create-btn").disabled = true;
  }
}

async function create(ev) {
  ev.preventDefault();
  const steps = $("#create-steps");
  const set = (items) => (steps.innerHTML = items.map(([t, s]) => `<li class="${s}">${t}</li>`).join(""));
  try {
    const { p, picks, limits } = readForm();
    await ensureWallet();
    const bal = await pub.readContract({ address: TUSD8, abi: erc20Abi, functionName: "balanceOf", args: [account] });
    if (bal < p.deposit) throw new Error(`Your wallet has ${fmtUsd(bal)} tUSD8; the deposit is ${fmtUsd(p.deposit)}.`);
    set([["Sign the tUSD8 permit (no gas)", ""], ["Open the allowance (1 transaction)", ""]]);
    const nonce = await pub.readContract({ address: TUSD8, abi: erc20Abi, functionName: "nonces", args: [account] });
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
    const sig = await walletClient.signTypedData({ account, ...permitTypedData({ chainId: chain.id, token: TUSD8, owner: account, spender: D.vault, value: p.deposit, nonce, deadline }) });
    const r = `0x${sig.slice(2, 66)}`, s = `0x${sig.slice(66, 130)}`, v = parseInt(sig.slice(130, 132), 16);
    set([["Permit signed", "done"], ["Open the allowance (1 transaction)", ""]]);
    const hash = await sendTx({ address: D.vault, abi: JatahVaultAbi, functionName: "createMandateWithPermit", args: [p, picks, limits, deadline, v, r, s] }, "Open allowance");
    const rc = await pub.getTransactionReceipt({ hash });
    const created = rc.logs.find((l) => l.address.toLowerCase() === D.vault.toLowerCase());
    const id = created ? BigInt(created.topics[1]) : null;
    set([["Permit signed", "done"], [`Allowance ${id ? "#" + id : ""} opened · ${link(explorerTx(hash), short(hash))}`, "done"]]);
    if (id) { $("#mid").value = id; await showMandate(); location.hash = "#mandate"; }
    loadReceipts();
  } catch (e) {
    set([[humanError(e), "err"]]);
    toast(humanError(e), "bad");
  }
}

async function cop(ev) {
  ev.preventDefault();
  const f = new FormData(ev.target);
  const addr = String(f.get("addr")).trim();
  const out = $("#cop-result");
  if (!isAddress(addr)) return (out.innerHTML = `<span style="color:var(--bad)">Not a valid address.</span>`);
  const ok = await pub.readContract({ address: D.registry, abi: PayeeRegistryAbi, functionName: "confirm", args: [getAddress(addr), String(f.get("name"))] });
  out.innerHTML = ok ? `<span style="color:var(--ok)">✓ Name matches a Verified payee</span>` : `<span style="color:var(--bad)">✗ No match. Don't pay this address under that name.</span>`;
}

async function main() {
  tickNet();
  setInterval(tickNet, 10_000);
  D = await loadDeployment();
  if (!D) {
    const b = $("#banner");
    b.textContent = "Contracts are not deployed to this network yet. Run the demo on a local fork (README) or check back soon.";
    b.classList.remove("hidden");
    return;
  }
  $("#addrs").innerHTML = `vault ${link(explorerAddr(D.vault), short(D.vault))} · registry ${link(explorerAddr(D.registry), short(D.registry))}`;
  loadProof().catch(() => {});
  await loadRegistry();
  await Promise.all([loadReceipts(), showMandate()]);
  setInterval(() => loadReceipts().catch(() => {}), 20_000);
}

$("#connect").addEventListener("click", async () => { try { await ensureWallet(); showMandate(); } catch (e) { toast(humanError(e), "bad"); } });
$("#lookup").addEventListener("submit", (e) => { e.preventDefault(); showMandate(); });
$("#review-btn").addEventListener("click", review);
$("#create-form").addEventListener("submit", create);
$("#create-form").addEventListener("input", () => ($("#create-btn").disabled = true));
$("#cop").addEventListener("submit", cop);
main().catch((e) => toast(humanError(e), "bad"));
