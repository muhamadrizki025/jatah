# Security review and threat model

Scope: `contracts/src/JatahVault.sol`, `contracts/src/PayeeRegistry.sol`, the x402 merchant/facilitator (`server/merchant.mjs`) and the agent client (`agent/agent.mjs`). Self-review by the author, not an external audit. Testnet only.

## What we protect

The owner's tUSD8 in a mandate. The invariant we care about:

> Whatever the agent key signs, at most `min(balance, periodCap − spentThisPeriod, perTxCap, payeeLimit − payeeSpent)` can move, only to a payee the owner allow-listed **and** the registry Verified, only before expiry, and never while paused or after revocation.

Checked by `testFuzz_neverExceedsCaps` and the invariant suite (`invariant_conservation`, `invariant_caps`, `invariant_revokedIsEmpty`: random sequences of spend / warp / top-up / withdraw / pause / revoke).

## Actors and trust

| Actor | Can | Cannot |
|---|---|---|
| Owner | create, top up, withdraw, change caps/expiry/payees, pause, rotate agent, revoke | spend as the agent (owner key ≠ agent key, tested) |
| Agent key | sign `Spend` messages; call `spendDirect` | change any limit, add a payee, withdraw, un-pause (all `NotOwner`, tested) |
| Facilitator / anyone | submit a signed `Spend` | change payee, amount, resource, or reuse it (EIP-712 covers every field; nonce is single-use) |
| Merchant | receive payments; register in the registry | verify itself; get paid while Pending or Suspended |
| Registry verifier (owner of `PayeeRegistry`) | mark payees Verified / Suspended | move anyone's money |

**Trust assumption:** the registry verifier is honest. A malicious verifier could verify an attacker address, but the attacker still needs to be on the owner's allow-list with a non-zero limit, so a verifier alone cannot drain a mandate. Ownership transfer is two-step (`Ownable2Step`).

## Threats and mitigations

| Threat | Mitigation | Test |
|---|---|---|
| Prompt injection: agent told to pay an attacker | payee must be allow-listed (limit > 0) **and** Verified | `test_promptInjection_unlistedAttackerBlocked`, demo scenario 2 (on-chain revert) |
| Owner tricked into listing an attacker | attacker must still pass Confirmation of Payee | `test_allowListedButUnverifiedPayeeBlocked` |
| Merchant changes its name/endpoint after verification | `register` resets status to Pending | `test_suspendedPayeeBlocked_andReRegisterNeedsReverify` |
| Leaked agent key | caps + allow-list bound the loss; owner can pause, rotate (old signatures die) or revoke | `test_rotateAgent_oldKeyDead`, `test_pause_unpause`, `test_revoke_refundsInstantly_andIsFinal` |
| Runaway agent loop | per-payment cap, rolling daily cap, per-merchant lifetime limit, the agent's own task budget | `test_perTxCap`, `test_periodCap_andRollover`, `test_payeeLifetimeLimit` |
| Double spend at the period boundary | windows aligned to creation time (`[start + k·period, …)`), not "24 h since last payment" | `test_periodWindowIsAligned_noDoubleSpendAtBoundary` |
| Signature replay (same vault) | per-mandate nonce | `test_spend_replayBlocked` |
| Replay on another vault / chain | EIP-712 domain includes chainId and vault address; the fork uses chain id 440050 | `test_spend_signatureForOtherVaultOrChainFails` |
| Facilitator tampering (redirect, inflate, swap resource) | all fields signed | `test_spend_tamperedFieldsFailSignature` |
| Stale signatures | `deadline` | `test_spend_expiredSignature` |
| Front-running a signed Spend | money still goes to the signed payee exactly once; merchant settlement is idempotent (finds the prior `Spent` by nonce) | `test_frontRunSubmission_paysSamePayeeOnce`, `x402.fork.test.mjs` "idempotent settlement" |
| Paying for one URL, receiving another | `resource = keccak256(method url#quoteId)` is signed and checked by the merchant; quotes are single-use with a 120 s TTL | `x402.fork.test.mjs` "can't buy another", "replaying the same X-PAYMENT" |
| Underpayment | merchant checks amount ≥ price before submitting | `x402.fork.test.mjs` "underpaying" |
| Permit front-run (griefing) | `createMandateWithPermit` ignores a failed permit if the allowance already exists | `test_createWithPermit_oneTx` |
| Reentrancy | `nonReentrant` on every state-changing token path, checks-effects-interactions; tUSD8 has no hooks | review |
| Owner locks funds by lowering caps | `availableNow` handles cap < spent without underflow; owner can always withdraw or revoke, even after expiry | `test_availableNow_whenCapLoweredBelowSpent`, `test_expiredMandate_ownerCanStillRecoverFunds` |
| Cancun-only opcodes on a Shanghai chain | `evm_version = shanghai`; `tools/check-shanghai.mjs` scans bytecode; no `*Transient` OZ contracts | CI script |
| Signature malleability | OpenZeppelin `ECDSA` rejects high-s; nonces make it moot | review |
| Smart-account agents | ERC-1271 via `SignatureChecker` | `test_smartAccountAgent_erc1271` |

## Known limitations (accepted for the hackathon)

- **Tokens sent directly to the vault are stuck.** No admin sweep on purpose: there is no admin who can touch mandates.
- **Rotating back to an old agent key** revives that key's unused, unexpired signatures. Deadlines (max 10 minutes in the client) bound this.
- **Single verifier** in `PayeeRegistry` (see trust assumption).
- **Merchant quote store is in memory.** Restarting the merchant forgets open quotes (buyers simply request a new quote). Multi-instance deployments need a shared store.
- **The facilitator key pays gas.** It is a hot key with only tQDAY; it cannot move mandate funds.
- **Not audited.** Do not use with real funds.

## Key handling in this repo

- Test keys live in `./.keys/*.key` (mode 600, git-ignored), created by `scripts/new-keys.mjs`. Nothing prints them.
- The fork uses its own chain id (440050) so nothing signed there is valid on Aevum 44005.
- The dashboard never asks for a private key; it uses the browser wallet (EIP-1193) and shows a plain-language review before each signature.
