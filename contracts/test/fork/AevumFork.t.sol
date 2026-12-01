// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {JatahVault, IPayeeRegistry} from "../../src/JatahVault.sol";
import {PayeeRegistry} from "../../src/PayeeRegistry.sol";

interface IPermitToken {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function nonces(address) external view returns (uint256);
}

/// @notice Same flows against the REAL tUSD8 (FiatToken proxy) on a fork of Aevum testnet.
///         Run with: forge test --match-path test/fork/* --fork-url https://rpc-test.qday.info
contract AevumForkTest is Test {
    IERC20 constant TUSD8 = IERC20(0x456569838f1d43009A91ebA4263147Afd7233483);
    bytes32 constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    function setUp() public {
        if (block.chainid != 44005) vm.skip(true);
    }

    PayeeRegistry reg;
    JatahVault vault;
    address owner;
    uint256 ownerKey;
    address agent;
    uint256 agentKey;
    address merchant;

    function _deploy() internal {
        (owner, ownerKey) = makeAddrAndKey("fork-owner");
        (agent, agentKey) = makeAddrAndKey("fork-agent");
        merchant = makeAddr("fork-merchant");
        address verifier = makeAddr("fork-verifier");
        reg = new PayeeRegistry(verifier);
        vault = new JatahVault(TUSD8, IPayeeRegistry(address(reg)));
        vm.prank(merchant);
        reg.register("Fork Weather", "https://x");
        vm.prank(verifier);
        reg.verify(merchant);
    }

    function _permitSig(uint256 value, uint256 dl) internal view returns (uint8 v, bytes32 r, bytes32 s) {
        bytes32 sh = keccak256(
            abi.encode(PERMIT_TYPEHASH, owner, address(vault), value, IPermitToken(address(TUSD8)).nonces(owner), dl)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", IPermitToken(address(TUSD8)).DOMAIN_SEPARATOR(), sh));
        (v, r, s) = vm.sign(ownerKey, digest);
    }

    function _createWithPermit() internal returns (uint256 id) {
        uint256 dl = block.timestamp + 600;
        (uint8 v, bytes32 r, bytes32 s) = _permitSig(1e6, dl);
        address[] memory p = new address[](1);
        p[0] = merchant;
        uint128[] memory l = new uint128[](1);
        l[0] = 1e6;
        JatahVault.MandateParams memory mp = JatahVault.MandateParams({
            agent: agent,
            deposit: 1e6,
            perTxCap: 1e5,
            periodCap: 5e5,
            period: 1 days,
            expiry: uint64(block.timestamp + 1 days),
            label: "fork"
        });
        vm.prank(owner);
        id = vault.createMandateWithPermit(mp, p, l, dl, v, r, s);
    }

    function test_fork_permitCreate_spend_revoke_realTUSD8() public {
        _deploy();
        deal(address(TUSD8), owner, 1e6);
        assertEq(TUSD8.balanceOf(owner), 1e6);
        uint256 id = _createWithPermit();
        assertEq(TUSD8.balanceOf(address(vault)), 1e6);

        uint256 dl = block.timestamp + 600;
        bytes32 res = keccak256("GET /fork");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, vault.spendDigest(id, merchant, 1e4, res, bytes32(uint256(1)), dl));
        vault.spend(id, merchant, 1e4, res, bytes32(uint256(1)), dl, abi.encodePacked(r, s, v));
        assertEq(TUSD8.balanceOf(merchant), 1e4);

        vm.prank(owner);
        vault.revoke(id);
        assertEq(TUSD8.balanceOf(owner), 1e6 - 1e4);
    }
}
