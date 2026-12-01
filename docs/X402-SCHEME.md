# x402 on Aevum: the `jatah` and `exact` schemes

Jatah's merchant server is an x402 resource server **and** facilitator for QDay Aevum. It follows the x402 v1 wire format: an unpaid request gets `402` with a JSON body listing `accepts`; the client retries with an `X-PAYMENT` header (base64 JSON); the server settles on-chain and answers `200` with `X-PAYMENT-RESPONSE` (base64 JSON).

Network ids: `aevum-testnet` (chain 44005), `aevum-fork` (local fork, chain 440050).

## 1. Unpaid request

```http
GET /weather?city=denpasar HTTP/1.1
Host: 127.0.0.1:4021
```

```http
HTTP/1.1 402 Payment Required
content-type: application/json

{
  "x402Version": 1,
  "error": "X-PAYMENT header is required",
  "accepts": [
    {
      "scheme": "jatah",
      "network": "aevum-testnet",
      "maxAmountRequired": "20000",
      "resource": "http://127.0.0.1:4021/weather?city=denpasar",
      "description": "3-day forecast for an Indonesian city",
      "mimeType": "application/json",
      "payTo": "0xa7c8BDbBc3962390F01aD76E0D5b97957e1E08Bf",
      "maxTimeoutSeconds": 120,
      "asset": "0x456569838f1d43009A91ebA4263147Afd7233483",
      "extra": {
        "vault": "0x…JatahVault",
        "chainId": 44005,
        "quoteId": "5f0c…",
        "resourceHash": "0x9b2b…",
        "name": "JatahVault",
        "version": "1"
      }
    },
    { "scheme": "exact", "…": "same fields", "extra": { "chainId": 44005, "quoteId": "5f0c…", "resourceHash": "0x9b2b…", "name": "tUSD8", "version": "2" } }
  ]
}
```

`resourceHash = keccak256(utf8("GET " + resource + "#" + quoteId))`. Quotes are single-use and expire after 120 s.

## 2. `jatah` scheme (mandate-backed agent payment)

The agent signs EIP-712:

```
domain  = { name: "JatahVault", version: "1", chainId: 44005, verifyingContract: <vault> }
Spend(uint256 mandateId, address payee, uint256 amount, bytes32 resource, bytes32 nonce, uint256 deadline)
```

with `payee = payTo`, `amount = maxAmountRequired`, `resource = extra.resourceHash`, a random 32-byte `nonce`, and `deadline = now + maxTimeoutSeconds`.

`X-PAYMENT` (before base64):

```json
{
  "x402Version": 1,
  "scheme": "jatah",
  "network": "aevum-testnet",
  "payload": {
    "chainId": 44005, "vault": "0x…", "mandateId": "1",
    "payee": "0xa7c8…08Bf", "amount": "20000",
    "resource": "0x9b2b…", "nonce": "0x5e1a…", "deadline": "1765400000",
    "quoteId": "5f0c…", "signature": "0x…65 bytes"
  }
}
```

Facilitator checks, in order: quote exists, matches the URL, is open and fresh → `payee == own address` → `amount ≥ price` → `resource` recomputed from the request → `vault` is the known vault → `simulateContract(JatahVault.spend)` → send (legacy tx) → wait for the receipt (retries on transient RPC errors, serialized nonces) → serve the data.

If `spend` reverts with `NonceUsed`, the facilitator looks for the matching `Spent` event (same mandate, payee, nonce, amount, resource). If it is there, the payment already landed (for example, someone front-ran the submission) and the buyer gets the data with that tx hash.

## 3. `exact` scheme (standard x402, plain wallet)

The payer signs tUSD8's EIP-3009 `TransferWithAuthorization` with `to = payTo`, `value = maxAmountRequired`, `validBefore = now + maxTimeoutSeconds`, and `nonce = extra.resourceHash` (so the authorization only buys this quote). The facilitator calls `tUSD8.transferWithAuthorization(...)`.

## 4. Success

```http
HTTP/1.1 200 OK
X-PAYMENT-RESPONSE: eyJzdWNjZXNzIjp0cnVlLCJ0cmFuc2FjdGlvbiI6IjB4…
```

decodes to

```json
{ "success": true, "transaction": "0x…", "network": "aevum-testnet", "blockNumber": "4580123" }
```

## 5. Errors (always JSON, always a sentence a person can read)

| HTTP | `code` | When |
|---|---|---|
| 402 | `UnknownQuote` / `QuoteExpired` | no such quote for this URL, or older than 120 s |
| 402 | `WrongPayee` / `WrongResource` / `WrongVault` / `Underpaid` | payload doesn't match the quote |
| 402 | `BadSignature` / `NonceUsed` / `SignatureExpired` | signature problems |
| 402 | `PayeeNotAllowed`, `PayeeNotVerified`, `OverPerTxCap`, `OverPeriodCap`, `OverPayeeLimit`, `OverBalance`, `Paused`, `Revoked`, `Expired` | the vault refused (message from `REASONS`) |
| 409 | `AlreadyPaid` / `Settling` | the quote was paid or is being settled |

## 6. Client in 10 lines (Node, viem)

```js
import { privateKeyToAccount } from "viem/accounts";
import { buildPayment, encodePayment, decodePaymentResponse } from "./sdk/x402.js";

const agent = privateKeyToAccount(process.env.AGENT_KEY);
const url = "http://127.0.0.1:4021/weather?city=denpasar";
const q = await fetch(url);                                        // 402
const req = (await q.json()).accepts.find((a) => a.scheme === "jatah");
const pay = await buildPayment({ requirement: req, account: agent, mandateId: 1n, chainId: 44005 });
const r = await fetch(url, { headers: { "X-PAYMENT": encodePayment(pay) } });
console.log(await r.json(), decodePaymentResponse(r.headers.get("x-payment-response")).transaction);
```
