// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {JatahVault, IPayeeRegistry} from "../src/JatahVault.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @dev Random sequences of owner + agent actions. Ghost variables track what should be true.
contract Handler is Test {
    JatahVault vault;
    MockUSD8 usd;
    address owner;
    uint256 agentKey;
    address payee;
    uint256 public id;
    uint256 public deposited;
    uint256 public refunded;
    uint256 public paid;
    uint256 nonce;

    constructor(JatahVault v, MockUSD8 u, address o, uint256 k, address p, uint256 i) {
        vault = v; usd = u; owner = o; agentKey = k; payee = p; id = i;
        deposited = vault.mandate(i).balance;
    }

    function spend(uint96 amt) external {
        uint256 a = bound(amt, 1, 2e5);
        if (vault.canSpend(id, payee, a) != JatahVault.Reason.Ok) return;
        uint256 dl = block.timestamp + 60;
        bytes32 n = bytes32(++nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, vault.spendDigest(id, payee, a, bytes32(0), n, dl));
        vault.spend(id, payee, a, bytes32(0), n, dl, abi.encodePacked(r, s, v));
        paid += a;
    }

    function warp(uint32 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 2 days));
    }

    function topUp(uint96 amt) external {
        if (vault.mandate(id).revoked) return;
        uint128 a = uint128(bound(amt, 1, 1e6));
        usd.mint(owner, a);
        vm.prank(owner);
        vault.topUp(id, a);
        deposited += a;
    }

    function withdraw(uint96 amt) external {
        JatahVault.Mandate memory m = vault.mandate(id);
        if (m.revoked || m.balance == 0) return;
        uint128 a = uint128(bound(amt, 1, m.balance));
        vm.prank(owner);
        vault.withdraw(id, a);
        refunded += a;
    }

    function pause(bool p) external {
        if (vault.mandate(id).revoked) return;
        vm.prank(owner);
        vault.setPaused(id, p);
    }

    function revoke() external {
        JatahVault.Mandate memory m = vault.mandate(id);
        if (m.revoked) return;
        vm.prank(owner);
        vault.revoke(id);
        refunded += m.balance;
    }
}

contract JatahVaultInvariantTest is Test {
    JatahVault vault;
    MockUSD8 usd;
    Handler h;
    address payee = makeAddr("payee");

    function setUp() public {
        vm.warp(1_800_000_000);
        (address owner,) = makeAddrAndKey("owner");
        (address agent, uint256 agentKey) = makeAddrAndKey("agent");
        usd = new MockUSD8();
        PayeeRegistry reg = new PayeeRegistry(address(this));
        vault = new JatahVault(IERC20(address(usd)), IPayeeRegistry(address(reg)));
        vm.prank(payee);
        reg.register("P", "https://p");
        reg.verify(payee);
        usd.mint(owner, 5e6);
        vm.prank(owner);
        usd.approve(address(vault), type(uint256).max);
        address[] memory ps = new address[](1);
        ps[0] = payee;
        uint128[] memory l = new uint128[](1);
        l[0] = 3e6;
        vm.prank(owner);
        uint256 id = vault.createMandate(
            JatahVault.MandateParams(agent, 5e6, 1e5, 5e5, 1 days, uint64(block.timestamp + 30 days), "inv"), ps, l
        );
        h = new Handler(vault, usd, owner, agentKey, payee, id);
        targetContract(address(h));
    }

    /// Money is conserved: vault balance == deposits - refunds - payments == mandate.balance.
    function invariant_conservation() public view {
        JatahVault.Mandate memory m = vault.mandate(h.id());
        assertEq(usd.balanceOf(address(vault)), m.balance);
        assertEq(h.deposited() - h.refunded() - h.paid(), m.balance);
        assertEq(usd.balanceOf(payee), h.paid());
        assertEq(m.totalSpent, h.paid());
    }

    /// The agent never exceeds the per-period cap or the payee's lifetime limit.
    function invariant_caps() public view {
        JatahVault.Mandate memory m = vault.mandate(h.id());
        assertLe(m.periodSpent, m.periodCap);
        assertLe(vault.payeeState(h.id(), payee).spent, 3e6);
    }

    /// A revoked mandate holds nothing.
    function invariant_revokedIsEmpty() public view {
        JatahVault.Mandate memory m = vault.mandate(h.id());
        if (m.revoked) assertEq(m.balance, 0);
    }
}
