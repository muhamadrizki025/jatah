// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {JatahVault, IPayeeRegistry} from "../src/JatahVault.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @dev Minimal ERC-1271 smart account whose signer is one EOA (stands in for a 4337 agent wallet).
contract MiniSmartAccount is IERC1271 {
    address public immutable signer;

    constructor(address s) {
        signer = s;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        return ECDSA.recover(hash, sig) == signer ? IERC1271.isValidSignature.selector : bytes4(0xffffffff);
    }
}

contract JatahVaultTest is Test {
    MockUSD8 usd;
    PayeeRegistry reg;
    JatahVault vault;

    address verifier = makeAddr("verifier");
    address owner;
    uint256 ownerKey;
    address agent;
    uint256 agentKey;
    address merchant = makeAddr("merchant");
    address merchant2 = makeAddr("merchant2");
    address attacker = makeAddr("attacker");
    address facilitator = makeAddr("facilitator");

    uint128 constant ONE = 1e6; // 1 tUSD8
    uint128 constant CENT = 1e4; // 0.01 tUSD8

    function setUp() public {
        vm.warp(1_800_000_000);
        (owner, ownerKey) = makeAddrAndKey("owner");
        (agent, agentKey) = makeAddrAndKey("agent");
        usd = new MockUSD8();
        reg = new PayeeRegistry(verifier);
        vault = new JatahVault(IERC20(address(usd)), IPayeeRegistry(address(reg)));

        _registerVerified(merchant, "Weather API");
        _registerVerified(merchant2, "FX API");
        vm.prank(attacker);
        reg.register("Totally Legit", "https://evil.example"); // registered but never verified

        usd.mint(owner, 100 * ONE);
        vm.prank(owner);
        usd.approve(address(vault), type(uint256).max);
    }

    function _registerVerified(address who, string memory name) internal {
        vm.prank(who);
        reg.register(name, "https://api.example");
        vm.prank(verifier);
        reg.verify(who);
    }

    function _params(uint128 deposit) internal view returns (JatahVault.MandateParams memory) {
        return JatahVault.MandateParams({
            agent: agent,
            deposit: deposit,
            perTxCap: 10 * CENT,
            periodCap: 50 * CENT,
            period: 1 days,
            expiry: uint64(block.timestamp + 7 days),
            label: "research agent"
        });
    }

    function _create() internal returns (uint256 id) {
        address[] memory p = new address[](2);
        p[0] = merchant;
        p[1] = merchant2;
        uint128[] memory l = new uint128[](2);
        l[0] = 2 * ONE;
        l[1] = 30 * CENT;
        vm.prank(owner);
        id = vault.createMandate(_params(5 * ONE), p, l);
    }

    function _sig(uint256 key, uint256 id, address payee, uint256 amount, bytes32 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        bytes32 d = vault.spendDigest(id, payee, amount, keccak256("GET /weather"), nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, d);
        return abi.encodePacked(r, s, v);
    }

    function _spend(uint256 id, address payee, uint256 amount, bytes32 nonce) internal {
        uint256 dl = block.timestamp + 300;
        bytes memory sig = _sig(agentKey, id, payee, amount, nonce, dl);
        vm.prank(facilitator);
        vault.spend(id, payee, amount, keccak256("GET /weather"), nonce, dl, sig);
    }

    function _expectReject(uint256 id, address payee, uint256 amount, bytes32 nonce, JatahVault.Reason r) internal {
        uint256 dl = block.timestamp + 300;
        bytes memory sig = _sig(agentKey, id, payee, amount, nonce, dl);
        vm.expectRevert(abi.encodeWithSelector(JatahVault.SpendRejected.selector, r));
        vm.prank(facilitator);
        vault.spend(id, payee, amount, keccak256("GET /weather"), nonce, dl, sig);
    }

    // ---------------------------------------------------------------- creation

    function test_create_locksDeposit_andIndexes() public {
        uint256 id = _create();
        assertEq(id, 1);
        assertEq(usd.balanceOf(address(vault)), 5 * ONE);
        JatahVault.Mandate memory m = vault.mandate(id);
        assertEq(m.owner, owner);
        assertEq(m.agent, agent);
        assertEq(m.balance, 5 * ONE);
        assertEq(vault.mandatesOfOwner(owner)[0], id);
        assertEq(vault.mandatesOfAgent(agent)[0], id);
        assertEq(vault.payeesOf(id).length, 2);
        assertEq(vault.availableNow(id), 50 * CENT);
    }

    function test_create_rejectsBadParams() public {
        address[] memory p = new address[](0);
        uint128[] memory l = new uint128[](0);
        JatahVault.MandateParams memory bad = _params(ONE);
        bad.perTxCap = bad.periodCap + 1;
        vm.prank(owner);
        vm.expectRevert(JatahVault.BadParams.selector);
        vault.createMandate(bad, p, l);

        bad = _params(ONE);
        bad.expiry = uint64(block.timestamp);
        vm.prank(owner);
        vm.expectRevert(JatahVault.BadParams.selector);
        vault.createMandate(bad, p, l);

        bad = _params(ONE);
        bad.period = 10;
        vm.prank(owner);
        vm.expectRevert(JatahVault.BadParams.selector);
        vault.createMandate(bad, p, l);

        bad = _params(ONE);
        bad.agent = address(0);
        vm.prank(owner);
        vm.expectRevert(JatahVault.ZeroAddress.selector);
        vault.createMandate(bad, p, l);

        address[] memory p1 = new address[](1);
        p1[0] = merchant;
        vm.prank(owner);
        vm.expectRevert(JatahVault.LengthMismatch.selector);
        vault.createMandate(_params(ONE), p1, l);
    }

    function test_createWithPermit_oneTx() public {
        (address o2, uint256 k2) = makeAddrAndKey("owner2");
        usd.mint(o2, ONE);
        uint256 dl = block.timestamp + 600;
        bytes32 structHash = keccak256(abi.encode(usd.PERMIT_TYPEHASH(), o2, address(vault), ONE, 0, dl));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usd.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k2, digest);
        address[] memory p = new address[](0);
        uint128[] memory l = new uint128[](0);
        vm.prank(o2);
        uint256 id = vault.createMandateWithPermit(_params(ONE), p, l, dl, v, r, s);
        assertEq(vault.mandate(id).balance, ONE);
        assertEq(usd.balanceOf(o2), 0);
    }

    // ---------------------------------------------------------------- spending

    function test_spend_happyPath_paysMerchant_andRecords() public {
        uint256 id = _create();
        vm.expectEmit(true, true, true, true);
        emit JatahVault.Spent(id, merchant, agent, 5 * CENT, keccak256("GET /weather"), bytes32(uint256(1)), facilitator);
        _spend(id, merchant, 5 * CENT, bytes32(uint256(1)));
        assertEq(usd.balanceOf(merchant), 5 * CENT);
        JatahVault.Mandate memory m = vault.mandate(id);
        assertEq(m.balance, 5 * ONE - 5 * CENT);
        assertEq(m.totalSpent, 5 * CENT);
        assertEq(m.periodSpent, 5 * CENT);
        assertEq(vault.payeeState(id, merchant).spent, 5 * CENT);
        assertTrue(vault.nonceUsed(id, bytes32(uint256(1))));
    }

    function test_spend_replayBlocked() public {
        uint256 id = _create();
        uint256 dl = block.timestamp + 300;
        bytes memory sig = _sig(agentKey, id, merchant, CENT, bytes32(uint256(7)), dl);
        vault.spend(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(7)), dl, sig);
        vm.expectRevert(JatahVault.NonceUsed.selector);
        vault.spend(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(7)), dl, sig);
    }

    function test_spend_tamperedFieldsFailSignature() public {
        uint256 id = _create();
        uint256 dl = block.timestamp + 300;
        bytes memory sig = _sig(agentKey, id, merchant, CENT, bytes32(uint256(1)), dl);
        // facilitator tries to redirect to itself / inflate amount / swap resource
        vm.expectRevert(JatahVault.BadSignature.selector);
        vault.spend(id, merchant2, CENT, keccak256("GET /weather"), bytes32(uint256(1)), dl, sig);
        vm.expectRevert(JatahVault.BadSignature.selector);
        vault.spend(id, merchant, 2 * CENT, keccak256("GET /weather"), bytes32(uint256(1)), dl, sig);
        vm.expectRevert(JatahVault.BadSignature.selector);
        vault.spend(id, merchant, CENT, keccak256("GET /other"), bytes32(uint256(1)), dl, sig);
    }

    function test_spend_wrongSignerRejected() public {
        uint256 id = _create();
        (, uint256 evilKey) = makeAddrAndKey("evil");
        uint256 dl = block.timestamp + 300;
        bytes memory sig = _sig(evilKey, id, merchant, CENT, bytes32(uint256(1)), dl);
        vm.expectRevert(JatahVault.BadSignature.selector);
        vault.spend(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(1)), dl, sig);
        // owner key is not the agent key either: owners manage, agents spend
        sig = _sig(ownerKey, id, merchant, CENT, bytes32(uint256(1)), dl);
        vm.expectRevert(JatahVault.BadSignature.selector);
        vault.spend(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(1)), dl, sig);
    }

    function test_spend_expiredSignature() public {
        uint256 id = _create();
        uint256 dl = block.timestamp + 300;
        bytes memory sig = _sig(agentKey, id, merchant, CENT, bytes32(uint256(1)), dl);
        vm.warp(dl + 1);
        vm.expectRevert(JatahVault.SignatureExpired.selector);
        vault.spend(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(1)), dl, sig);
    }

    function test_spend_signatureForOtherVaultOrChainFails() public {
        uint256 id = _create();
        JatahVault other = new JatahVault(IERC20(address(usd)), IPayeeRegistry(address(reg)));
        uint256 dl = block.timestamp + 300;
        bytes32 d = other.spendDigest(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(1)), dl);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, d);
        vm.expectRevert(JatahVault.BadSignature.selector);
        vault.spend(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(1)), dl, abi.encodePacked(r, s, v));
    }

    function test_promptInjection_unlistedAttackerBlocked() public {
        uint256 id = _create();
        _expectReject(id, attacker, CENT, bytes32(uint256(1)), JatahVault.Reason.PayeeNotAllowed);
    }

    function test_allowListedButUnverifiedPayeeBlocked() public {
        uint256 id = _create();
        vm.prank(owner);
        vault.setPayeeLimit(id, attacker, ONE); // owner was tricked into listing it
        _expectReject(id, attacker, CENT, bytes32(uint256(1)), JatahVault.Reason.PayeeNotVerified);
    }

    function test_suspendedPayeeBlocked_andReRegisterNeedsReverify() public {
        uint256 id = _create();
        vm.prank(verifier);
        reg.suspend(merchant);
        _expectReject(id, merchant, CENT, bytes32(uint256(1)), JatahVault.Reason.PayeeNotVerified);
        vm.prank(verifier);
        reg.verify(merchant);
        _spend(id, merchant, CENT, bytes32(uint256(1)));
        vm.prank(merchant);
        reg.register("Weather API v2", "https://new.example"); // name change => Pending again
        _expectReject(id, merchant, CENT, bytes32(uint256(2)), JatahVault.Reason.PayeeNotVerified);
    }

    function test_perTxCap() public {
        uint256 id = _create();
        _expectReject(id, merchant, 10 * CENT + 1, bytes32(uint256(1)), JatahVault.Reason.OverPerTxCap);
        _spend(id, merchant, 10 * CENT, bytes32(uint256(2)));
    }

    function test_periodCap_andRollover() public {
        uint256 id = _create();
        for (uint256 i = 1; i <= 5; ++i) {
            _spend(id, merchant, 10 * CENT, bytes32(i));
        }
        assertEq(vault.availableNow(id), 0);
        _expectReject(id, merchant, CENT, bytes32(uint256(6)), JatahVault.Reason.OverPeriodCap);
        vm.warp(block.timestamp + 1 days);
        assertEq(vault.availableNow(id), 50 * CENT);
        _spend(id, merchant, 10 * CENT, bytes32(uint256(7)));
        assertEq(vault.mandate(id).periodSpent, 10 * CENT);
    }

    function test_periodWindowIsAligned_noDoubleSpendAtBoundary() public {
        uint256 id = _create();
        uint64 start = vault.mandate(id).periodStart;
        vm.warp(start + 1 days - 1);
        for (uint256 i = 1; i <= 5; ++i) {
            _spend(id, merchant, 10 * CENT, bytes32(i));
        }
        vm.warp(start + 1 days + 10); // new window started 10s ago
        for (uint256 i = 6; i <= 10; ++i) {
            _spend(id, merchant, 10 * CENT, bytes32(i));
        }
        _expectReject(id, merchant, CENT, bytes32(uint256(11)), JatahVault.Reason.OverPeriodCap);
        assertEq(vault.mandate(id).periodStart, start + 1 days);
        vm.warp(start + 3 days + 5); // skip a window entirely
        _spend(id, merchant, CENT, bytes32(uint256(12)));
        assertEq(vault.mandate(id).periodStart, start + 3 days);
    }

    function test_payeeLifetimeLimit() public {
        uint256 id = _create();
        _spend(id, merchant2, 10 * CENT, bytes32(uint256(1)));
        _spend(id, merchant2, 10 * CENT, bytes32(uint256(2)));
        _spend(id, merchant2, 10 * CENT, bytes32(uint256(3)));
        _expectReject(id, merchant2, CENT, bytes32(uint256(4)), JatahVault.Reason.OverPayeeLimit);
        // removing a payee (limit 0) blocks it entirely
        vm.prank(owner);
        vault.setPayeeLimit(id, merchant, 0);
        _expectReject(id, merchant, CENT, bytes32(uint256(5)), JatahVault.Reason.PayeeNotAllowed);
    }

    function test_overBalance() public {
        address[] memory p = new address[](1);
        p[0] = merchant;
        uint128[] memory l = new uint128[](1);
        l[0] = ONE;
        vm.prank(owner);
        uint256 id = vault.createMandate(_params(5 * CENT), p, l);
        _expectReject(id, merchant, 6 * CENT, bytes32(uint256(1)), JatahVault.Reason.OverBalance);
        assertEq(vault.availableNow(id), 5 * CENT);
    }

    function test_expiry() public {
        uint256 id = _create();
        vm.warp(block.timestamp + 7 days + 1);
        _expectReject(id, merchant, CENT, bytes32(uint256(1)), JatahVault.Reason.Expired);
        assertEq(vault.availableNow(id), 0);
    }

    function test_zeroAmount() public {
        uint256 id = _create();
        _expectReject(id, merchant, 0, bytes32(uint256(1)), JatahVault.Reason.ZeroAmount);
    }

    // ---------------------------------------------------------------- owner controls

    function test_pause_unpause() public {
        uint256 id = _create();
        vm.prank(owner);
        vault.setPaused(id, true);
        _expectReject(id, merchant, CENT, bytes32(uint256(1)), JatahVault.Reason.Paused);
        vm.prank(owner);
        vault.setPaused(id, false);
        _spend(id, merchant, CENT, bytes32(uint256(1)));
    }

    function test_revoke_refundsInstantly_andIsFinal() public {
        uint256 id = _create();
        _spend(id, merchant, 10 * CENT, bytes32(uint256(1)));
        uint256 before = usd.balanceOf(owner);
        vm.prank(owner);
        vault.revoke(id);
        assertEq(usd.balanceOf(owner) - before, 5 * ONE - 10 * CENT);
        assertEq(usd.balanceOf(address(vault)), 0);
        _expectReject(id, merchant, CENT, bytes32(uint256(2)), JatahVault.Reason.Revoked);
        vm.startPrank(owner);
        vm.expectRevert(JatahVault.MandateClosed.selector);
        vault.setPaused(id, false);
        vm.expectRevert(JatahVault.MandateClosed.selector);
        vault.topUp(id, ONE);
        vm.expectRevert(JatahVault.MandateClosed.selector);
        vault.revoke(id);
        vm.stopPrank();
    }

    function test_onlyOwnerControls() public {
        uint256 id = _create();
        vm.startPrank(agent); // the agent cannot loosen its own leash
        vm.expectRevert(JatahVault.NotOwner.selector);
        vault.setPayeeLimit(id, attacker, ONE);
        vm.expectRevert(JatahVault.NotOwner.selector);
        vault.updateLimits(id, ONE, ONE, uint64(block.timestamp + 1 days));
        vm.expectRevert(JatahVault.NotOwner.selector);
        vault.withdraw(id, ONE);
        vm.expectRevert(JatahVault.NotOwner.selector);
        vault.rotateAgent(id, attacker);
        vm.expectRevert(JatahVault.NotOwner.selector);
        vault.setPaused(id, false);
        vm.expectRevert(JatahVault.NotOwner.selector);
        vault.revoke(id);
        vm.stopPrank();
    }

    function test_topUp_withdraw_updateLimits() public {
        uint256 id = _create();
        vm.startPrank(owner);
        vault.topUp(id, ONE);
        assertEq(vault.mandate(id).balance, 6 * ONE);
        vault.withdraw(id, 2 * ONE);
        assertEq(vault.mandate(id).balance, 4 * ONE);
        vm.expectRevert(JatahVault.BadParams.selector);
        vault.withdraw(id, 5 * ONE);
        vault.updateLimits(id, CENT, 2 * CENT, uint64(block.timestamp + 1 days));
        vm.stopPrank();
        _expectReject(id, merchant, 2 * CENT, bytes32(uint256(1)), JatahVault.Reason.OverPerTxCap);
        _spend(id, merchant, CENT, bytes32(uint256(2)));
    }

    function test_rotateAgent_oldKeyDead() public {
        uint256 id = _create();
        (address agent2, uint256 agent2Key) = makeAddrAndKey("agent2");
        uint256 dl = block.timestamp + 300;
        bytes memory oldSig = _sig(agentKey, id, merchant, CENT, bytes32(uint256(1)), dl);
        vm.prank(owner);
        vault.rotateAgent(id, agent2);
        vm.expectRevert(JatahVault.BadSignature.selector);
        vault.spend(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(1)), dl, oldSig);
        bytes memory newSig = _sig(agent2Key, id, merchant, CENT, bytes32(uint256(1)), dl);
        vault.spend(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(1)), dl, newSig);
        assertEq(vault.mandatesOfAgent(agent2)[0], id);
    }

    function test_spendDirect_onlyAgent() public {
        uint256 id = _create();
        vm.prank(attacker);
        vm.expectRevert(JatahVault.BadSignature.selector);
        vault.spendDirect(id, merchant, CENT, bytes32(0), bytes32(uint256(1)));
        vm.prank(agent);
        vault.spendDirect(id, merchant, CENT, bytes32(0), bytes32(uint256(1)));
        assertEq(usd.balanceOf(merchant), CENT);
    }

    function test_smartAccountAgent_erc1271() public {
        (address signer, uint256 signerKey) = makeAddrAndKey("sa-signer");
        MiniSmartAccount sa = new MiniSmartAccount(signer);
        JatahVault.MandateParams memory p = _params(ONE);
        p.agent = address(sa);
        address[] memory ps = new address[](1);
        ps[0] = merchant;
        uint128[] memory l = new uint128[](1);
        l[0] = ONE;
        vm.prank(owner);
        uint256 id = vault.createMandate(p, ps, l);
        uint256 dl = block.timestamp + 300;
        bytes memory sig = _sig(signerKey, id, merchant, CENT, bytes32(uint256(1)), dl);
        vault.spend(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(1)), dl, sig);
        assertEq(usd.balanceOf(merchant), CENT);
    }

    function test_canSpend_reasons() public {
        uint256 id = _create();
        assertEq(uint8(vault.canSpend(id, merchant, CENT)), uint8(JatahVault.Reason.Ok));
        assertEq(uint8(vault.canSpend(id, attacker, CENT)), uint8(JatahVault.Reason.PayeeNotAllowed));
        assertEq(uint8(vault.canSpend(99, merchant, CENT)), uint8(JatahVault.Reason.UnknownMandate));
        assertEq(uint8(vault.canSpend(id, merchant, ONE)), uint8(JatahVault.Reason.OverPerTxCap));
    }

    function test_unknownMandateSpendFails() public {
        uint256 dl = block.timestamp + 300;
        bytes memory sig = _sig(agentKey, 42, merchant, CENT, bytes32(uint256(1)), dl);
        vm.expectRevert(JatahVault.BadSignature.selector);
        vault.spend(42, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(1)), dl, sig);
    }

    function test_payeeList_noDuplicateAfterRemoveAndReAdd() public {
        uint256 id = _create();
        vm.startPrank(owner);
        vault.setPayeeLimit(id, merchant, 0);
        vault.setPayeeLimit(id, merchant, ONE);
        vm.stopPrank();
        assertEq(vault.payeesOf(id).length, 2);
    }

    function test_availableNow_whenCapLoweredBelowSpent() public {
        uint256 id = _create();
        _spend(id, merchant, 10 * CENT, bytes32(uint256(1)));
        _spend(id, merchant, 10 * CENT, bytes32(uint256(2)));
        vm.prank(owner);
        vault.updateLimits(id, 5 * CENT, 10 * CENT, uint64(block.timestamp + 1 days));
        assertEq(vault.availableNow(id), 0); // must not revert on underflow
        _expectReject(id, merchant, CENT, bytes32(uint256(3)), JatahVault.Reason.OverPeriodCap);
    }

    function test_expiredMandate_ownerCanStillRecoverFunds() public {
        uint256 id = _create();
        vm.warp(block.timestamp + 30 days);
        vm.prank(owner);
        vault.withdraw(id, ONE);
        uint256 before = usd.balanceOf(owner);
        vm.prank(owner);
        vault.revoke(id);
        assertEq(usd.balanceOf(owner) - before, 4 * ONE);
    }

    function test_frontRunSubmission_paysSamePayeeOnce() public {
        uint256 id = _create();
        uint256 dl = block.timestamp + 300;
        bytes memory sig = _sig(agentKey, id, merchant, CENT, bytes32(uint256(9)), dl);
        vm.prank(attacker); // a third party copies the signed payload from the mempool
        vault.spend(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(9)), dl, sig);
        vm.prank(facilitator);
        vm.expectRevert(JatahVault.NonceUsed.selector);
        vault.spend(id, merchant, CENT, keccak256("GET /weather"), bytes32(uint256(9)), dl, sig);
        assertEq(usd.balanceOf(merchant), CENT); // money still went to the merchant, exactly once
    }

    // ---------------------------------------------------------------- fuzz

    /// The agent can never move more than the owner allowed, whatever it signs.
    function testFuzz_neverExceedsCaps(uint96[12] memory amounts, uint8[12] memory hops) public {
        uint256 id = _create();
        uint256 paid;
        for (uint256 i; i < amounts.length; ++i) {
            uint256 amt = bound(amounts[i], 1, 20 * CENT);
            vm.warp(block.timestamp + uint256(hops[i]) * 1 hours);
            if (vault.canSpend(id, merchant, amt) == JatahVault.Reason.Ok) {
                _spend(id, merchant, amt, bytes32(i + 1));
                paid += amt;
            }
            JatahVault.Mandate memory m = vault.mandate(id);
            assertLe(m.periodSpent, m.periodCap);
            assertLe(m.totalSpent, 5 * ONE);
            assertLe(vault.payeeState(id, merchant).spent, 2 * ONE);
            assertEq(m.balance + m.totalSpent, 5 * ONE);
        }
        assertEq(usd.balanceOf(merchant), paid);
        assertEq(usd.balanceOf(address(vault)), 5 * ONE - paid);
    }

    function testFuzz_registryNameConfirm(string memory name) public {
        vm.assume(bytes(name).length > 0 && bytes(name).length <= 64);
        address m = makeAddr("m");
        vm.prank(m);
        reg.register(name, "https://x");
        assertFalse(reg.confirm(m, name)); // pending is not confirmable
        vm.prank(verifier);
        reg.verify(m);
        assertTrue(reg.confirm(m, name));
        assertFalse(reg.confirm(m, string.concat(name, " ")));
    }
}
