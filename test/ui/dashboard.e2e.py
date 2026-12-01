# Browser E2E of the dashboard against a local anvil fork of Aevum (real tUSD8).
# An injected EIP-1193 provider forwards to anvil, where account #0 is unlocked, so the real
# permit-sign + createMandateWithPermit + freeze + revoke flows run end to end in Chromium.
#   anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --chain-id 440050 --port 8555
#   npm run demo (NETWORK=fork) ; INCLUDE_FORK=1 npm run build:web ; python3 -m http.server -d web/dist 8088
#   python3 test/ui/dashboard.e2e.py
import asyncio, glob, json, sys, urllib.request
from playwright.async_api import async_playwright

RPC = "http://127.0.0.1:8555"
URL = "http://127.0.0.1:8088/?network=fork"
OWNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"  # anvil #0, public test key, local only
TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483"
MM = "0x4d4b7031D35B74215bebe33F6AF6e682Ea99d0b1"

def rpc(method, params):
    req = urllib.request.Request(RPC, json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(), {"content-type": "application/json"})
    return json.load(urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req))

def fund_owner():
    rpc("anvil_impersonateAccount", [MM])
    rpc("anvil_setBalance", [MM, "0x56BC75E2D63100000"])
    # configureMinter(MM, 1e15) then mint(OWNER, 5 tUSD8)
    rpc("eth_sendTransaction", [{"from": MM, "to": TUSD8, "data": "0x4e44d956" + MM[2:].lower().rjust(64, "0") + hex(10**15)[2:].rjust(64, "0")}])
    rpc("eth_sendTransaction", [{"from": MM, "to": TUSD8, "data": "0x40c10f19" + OWNER[2:].lower().rjust(64, "0") + hex(5 * 10**6)[2:].rjust(64, "0")}])

PROVIDER = """
window.ethereum = {
  isMetaMask: true,
  async request({ method, params }) {
    if (method === 'eth_requestAccounts' || method === 'eth_accounts') return ['%s'];
    if (method === 'eth_chainId') return '0x6b6f2';
    if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return null;
    const r = await fetch('%s', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then(r => r.json());
    if (r.error) { const e = new Error(r.error.message); e.code = r.error.code; e.data = r.error.data; throw e; }
    return r.result;
  },
  on() {}, removeListener() {},
};
window.confirm = () => true;
""" % (OWNER, RPC)

async def main():
    fund_owner()
    exe = glob.glob("/home/*/.cache/ms-playwright/chromium_headless_shell-*/*/chrome-headless-shell")
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path=exe[0] if exe else None)
        pg = await b.new_page(viewport={"width": 1280, "height": 900})
        errors = []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        await pg.add_init_script(PROVIDER)
        await pg.goto(URL, wait_until="networkidle")
        await pg.wait_for_selector("#payee-picks input[type=checkbox]")
        await pg.click("#connect")
        await pg.fill("input[name=agent]", "0xeAA5327E6A4652E69E5CE22fEDdFEd4b02B46E74")
        await pg.fill("input[name=deposit]", "1")
        await pg.click("#review-btn")
        review = await pg.inner_text("#create-review")
        assert "1.00 tUSD8" in review, review
        await pg.click("#create-btn")
        await pg.wait_for_function("document.querySelector('#create-steps').innerText.includes('opened') || document.querySelector('#create-steps li.err')", timeout=60000)
        steps = await pg.inner_text("#create-steps")
        print("create:", steps.replace("\n", " | "))
        assert "opened" in steps, steps
        await pg.wait_for_selector("[data-act=pause]", timeout=20000)
        mid = await pg.input_value("#mid")
        await pg.click("[data-act=pause]")
        await pg.wait_for_selector(".mandate-view .chip-warn", timeout=30000)
        print(f"freeze: mandate #{mid} shows Paused")
        await pg.screenshot(path="/tmp/ui-owner.png", full_page=False)
        await pg.click("[data-act=revoke]")
        await pg.wait_for_selector(".mandate-view .chip-bad", timeout=30000)
        print(f"revoke: mandate #{mid} shows", await pg.inner_text(".mandate-view .chip-bad"))
        # bad input -> plain-language message, nothing sent
        await pg.fill("input[name=perTx]", "1")
        await pg.fill("input[name=daily]", "0.5")
        await pg.click("#review-btn")
        msg = await pg.inner_text("#create-review")
        assert "can't be bigger" in msg, msg
        print("validation:", msg.strip())
        assert not errors, errors
        await b.close()
    print("UI E2E PASS")

asyncio.run(main())
