// Creates fresh TEST wallets in ./.keys (mode 600). Never reuse a wallet that holds real funds.
import { mkdirSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
const dir = process.env.JATAH_KEYS_DIR ?? ".keys";
mkdirSync(dir, { recursive: true, mode: 0o700 });
for (const name of ["deployer", "agent", "merchant", "merchant2", "payer"]) {
  const p = `${dir}/${name}.key`;
  if (existsSync(p)) continue;
  const k = generatePrivateKey();
  writeFileSync(p, k, { mode: 0o600 });
  chmodSync(p, 0o600);
  console.log(name.padEnd(10), privateKeyToAccount(k).address);
}
