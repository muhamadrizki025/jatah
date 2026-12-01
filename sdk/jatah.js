// Jatah SDK: shared by the x402 merchant server, the agent, the demo script and the browser dashboard.
// No Node-only imports here, so esbuild can bundle it for the web.
import { defineChain, keccak256, toHex, stringToHex, parseAbi, getAddress } from "viem";
import { JatahVaultAbi, PayeeRegistryAbi } from "./abi.js";

export { JatahVaultAbi, PayeeRegistryAbi };

export const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483";
export const TUSD8_DECIMALS = 6;

export const aevum = defineChain({
  id: 44005,
  name: "QDay Aevum Testnet",
  nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc-test.qday.info"] } },
  blockExplorers: { default: { name: "Aevum Explorer", url: "https://explorer-test.qday.info" } },
  testnet: true,
});

/** Local anvil fork of Aevum (own chain id so signatures can't be replayed on the real testnet). */
export const aevumFork = defineChain({
  id: 440050,
  name: "Aevum fork (local)",
  nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8555"] } },
  testnet: true,
});

export const chains = { aevum, fork: aevumFork };

export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function nonces(address) view returns (uint256)",
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function authorizationState(address,bytes32) view returns (bool)",
  "function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/** JatahVault.Reason enum, in contract order, with plain-language text for people. */
export const REASONS = [
  ["Ok", "Payment allowed."],
  ["UnknownMandate", "This allowance does not exist."],
  ["Revoked", "The owner revoked this allowance. No more payments are possible."],
  ["Paused", "The owner paused this allowance. Payments resume when they unpause it."],
  ["Expired", "This allowance has expired. Ask the owner to extend it."],
  ["ZeroAmount", "The amount must be more than zero."],
  ["PayeeNotAllowed", "This merchant is not on the owner's allow-list. Payment blocked."],
  ["PayeeNotVerified", "This merchant failed Confirmation of Payee (not verified in the registry)."],
  ["OverPayeeLimit", "This would go over what the owner allows for this merchant."],
  ["OverPerTxCap", "This single payment is bigger than the per-payment cap."],
  ["OverPeriodCap", "This would go over the daily (per-period) cap. Try again in the next period."],
  ["OverBalance", "Not enough tUSD8 left in the allowance. Ask the owner to top up."],
];
export const reasonName = (i) => REASONS[Number(i)]?.[0] ?? `Reason${i}`;
export const reasonText = (i) => REASONS[Number(i)]?.[1] ?? "Unknown reason.";

export const fmtUsd = (atomic) => {
  const n = BigInt(atomic);
  const whole = n / 1_000_000n;
  const frac = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac.padEnd(2, "0")}` : `${whole}.00`;
};
export const usd = (s) => {
  const [w, f = ""] = String(s).split(".");
  return BigInt(w) * 1_000_000n + BigInt((f + "000000").slice(0, 6));
};

/** What a payment buys: binds a signature to one HTTP request (method + full URL + quote id). */
export const resourceHash = (method, url, quoteId) => keccak256(stringToHex(`${method.toUpperCase()} ${url}#${quoteId}`));

export const randomNonce = () => {
  const b = new Uint8Array(32);
  globalThis.crypto.getRandomValues(b);
  return toHex(b);
};

/** EIP-712 typed data for a JatahVault Spend. */
export function spendTypedData({ chainId, vault, mandateId, payee, amount, resource, nonce, deadline }) {
  return {
    domain: { name: "JatahVault", version: "1", chainId, verifyingContract: getAddress(vault) },
    types: {
      Spend: [
        { name: "mandateId", type: "uint256" },
        { name: "payee", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "resource", type: "bytes32" },
        { name: "nonce", type: "bytes32" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Spend",
    message: {
      mandateId: BigInt(mandateId),
      payee: getAddress(payee),
      amount: BigInt(amount),
      resource,
      nonce,
      deadline: BigInt(deadline),
    },
  };
}

/** EIP-3009 TransferWithAuthorization typed data for tUSD8 (x402 "exact" scheme). */
export function transferAuthTypedData({ chainId, token, from, to, value, validAfter, validBefore, nonce }) {
  return {
    domain: { name: "tUSD8", version: "2", chainId, verifyingContract: getAddress(token) },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: getAddress(from),
      to: getAddress(to),
      value: BigInt(value),
      validAfter: BigInt(validAfter),
      validBefore: BigInt(validBefore),
      nonce,
    },
  };
}

/** EIP-2612 permit typed data for tUSD8 (one-transaction mandate creation). */
export function permitTypedData({ chainId, token, owner, spender, value, nonce, deadline }) {
  return {
    domain: { name: "tUSD8", version: "2", chainId, verifyingContract: getAddress(token) },
    types: {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Permit",
    message: {
      owner: getAddress(owner),
      spender: getAddress(spender),
      value: BigInt(value),
      nonce: BigInt(nonce),
      deadline: BigInt(deadline),
    },
  };
}

/** eth_getLogs over Aevum's 1,000-block limit, in chunks. */
export async function getLogsChunked(client, params, { fromBlock, toBlock, step = 1000n } = {}) {
  const end = toBlock ?? (await client.getBlockNumber());
  const out = [];
  for (let start = BigInt(fromBlock); start <= end; start += step) {
    const stop = start + step - 1n > end ? end : start + step - 1n;
    out.push(...(await client.getContractEvents({ ...params, fromBlock: start, toBlock: stop })));
  }
  return out;
}

export const explorerTx = (h) => `https://explorer-test.qday.info/tx/${h}`;
export const explorerAddr = (a) => `https://explorer-test.qday.info/address/${a}`;
