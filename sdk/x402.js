// x402 (HTTP 402 Payment Required) on QDay Aevum, with two payment schemes:
//   "jatah"  - the agent signs a JatahVault Spend; the money comes out of an owner-funded mandate,
//              so every payment is checked on-chain against caps, allow-list, CoP, expiry, revocation.
//   "exact"  - the standard x402 EVM scheme: the payer signs an EIP-3009 TransferWithAuthorization
//              on tUSD8 directly (for wallets that have no mandate).
// Wire format follows x402 v1: 402 JSON body with `accepts`, request header `X-PAYMENT` (base64 JSON),
// response header `X-PAYMENT-RESPONSE` (base64 JSON with the settlement tx hash).
import { getAddress } from "viem";
import { spendTypedData, transferAuthTypedData, resourceHash, randomNonce } from "./jatah.js";

export const X402_VERSION = 1;
export const NETWORK = { 44005: "aevum-testnet", 440050: "aevum-fork" };

const b64 = (obj) =>
  typeof Buffer !== "undefined"
    ? Buffer.from(JSON.stringify(obj)).toString("base64")
    : btoa(unescape(encodeURIComponent(JSON.stringify(obj))));
const unb64 = (s) =>
  JSON.parse(
    typeof Buffer !== "undefined" ? Buffer.from(s, "base64").toString("utf8") : decodeURIComponent(escape(atob(s))),
  );

export const encodePayment = (p) => b64(p);
export const decodePayment = (h) => unb64(h);
export const encodePaymentResponse = (p) => b64(p);
export const decodePaymentResponse = (h) => unb64(h);

const bigintSafe = (o) => JSON.parse(JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

/**
 * Client side: build the X-PAYMENT header for a 402 requirement, signing with `account`
 * (a viem LocalAccount or anything with signTypedData).
 */
export async function buildPayment({ requirement, account, mandateId, chainId, now = Math.floor(Date.now() / 1000) }) {
  const deadline = now + Math.min(Number(requirement.maxTimeoutSeconds ?? 120), 600);
  if (requirement.scheme === "jatah") {
    const msg = {
      chainId,
      vault: requirement.extra.vault,
      mandateId,
      payee: requirement.payTo,
      amount: BigInt(requirement.maxAmountRequired),
      resource: requirement.extra.resourceHash,
      nonce: randomNonce(),
      deadline,
    };
    const signature = await account.signTypedData(spendTypedData(msg));
    return {
      x402Version: X402_VERSION,
      scheme: "jatah",
      network: requirement.network,
      payload: bigintSafe({ ...msg, quoteId: requirement.extra.quoteId, signature }),
    };
  }
  if (requirement.scheme === "exact") {
    const authorization = {
      from: account.address,
      to: requirement.payTo,
      value: BigInt(requirement.maxAmountRequired),
      validAfter: 0n,
      validBefore: BigInt(deadline),
      nonce: requirement.extra.resourceHash, // binds the transfer to this quote
    };
    const signature = await account.signTypedData(
      transferAuthTypedData({ chainId, token: requirement.asset, ...authorization }),
    );
    return {
      x402Version: X402_VERSION,
      scheme: "exact",
      network: requirement.network,
      payload: bigintSafe({ authorization, signature, quoteId: requirement.extra.quoteId }),
    };
  }
  throw new Error(`unsupported scheme ${requirement.scheme}`);
}

/** Server side: the 402 body for one priced route. */
export function paymentRequired({ url, method = "GET", price, payTo, asset, vault, chainId, description, quoteId, error }) {
  const rh = resourceHash(method, url, quoteId);
  const base = {
    network: NETWORK[chainId] ?? `eip155:${chainId}`,
    maxAmountRequired: price.toString(),
    resource: url,
    description,
    mimeType: "application/json",
    payTo: getAddress(payTo),
    maxTimeoutSeconds: 120,
    asset: getAddress(asset),
  };
  return {
    x402Version: X402_VERSION,
    error: error ?? "X-PAYMENT header is required",
    accepts: [
      { ...base, scheme: "jatah", extra: { vault: getAddress(vault), chainId, quoteId, resourceHash: rh, name: "JatahVault", version: "1" } },
      { ...base, scheme: "exact", extra: { chainId, quoteId, resourceHash: rh, name: "tUSD8", version: "2" } },
    ],
  };
}
