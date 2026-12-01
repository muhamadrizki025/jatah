# Jatah — common commands. See README for details.
FORK_RPC := http://127.0.0.1:8555
.PHONY: install build test test-fork fork demo-fork demo-aevum web e2e
install: ## submodules + npm
	git submodule update --init --recursive && npm install
build: ## compile + Shanghai opcode check + export ABIs
	cd contracts && forge build && node ../tools/check-shanghai.mjs out && cd .. && node tools/export-abi.mjs
test: ## contract unit/fuzz/invariant tests + SDK tests
	cd contracts && forge test --no-match-path 'test/fork/*' && cd .. && npm test
test-fork: ## real tUSD8 on a fork of Aevum
	cd contracts && forge test --match-path 'test/fork/*' --fork-url https://rpc-test.qday.info
fork: ## local copy of Aevum testnet (chain 440050)
	anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --chain-id 440050 --port 8555
demo-fork: ## deploy + all scenarios on the fork
	NETWORK=fork node scripts/demo.mjs all
demo-aevum: ## deploy + all scenarios on Aevum testnet (fund the deployer first)
	NETWORK=aevum node scripts/demo.mjs all
web: ## build the static dashboard into web/dist
	node tools/build-web.mjs
e2e: ## x402 edge cases + browser E2E (needs `make fork` + `make demo-fork`)
	node --test test/x402.fork.test.mjs && INCLUDE_FORK=1 node tools/build-web.mjs && python3 test/ui/dashboard.e2e.py
