// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IPayeeRegistry {
    function isVerified(address payee) external view returns (bool);
}

interface IERC2612 {
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external;
}

/// @title JatahVault
/// @notice "Jatah" is Indonesian for an allowance. A human (owner) locks tUSD8 into a mandate for one
///         AI agent key. The agent can then pay per request (x402 style) but only:
///           - to payees the owner allow-listed, each with its own lifetime cap,
///           - that are Verified in the PayeeRegistry (Confirmation of Payee),
///           - up to a per-payment cap and a rolling per-period cap,
///           - before the mandate expires, while it is not paused or revoked.
///         The agent never holds the money. A leaked agent key or a prompt-injected agent can at most
///         spend what the owner already allowed, to merchants the owner already chose.
/// @dev Payments are EIP-712 `Spend` messages signed by the agent (EOA or ERC-1271 smart account) and
///      submitted by anyone, usually the merchant's x402 facilitator, which pays the gas. Each Spend
///      binds the payee, the amount, a resource hash (what was bought) and a one-time nonce.
contract JatahVault is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Reason {
        Ok,
        UnknownMandate,
        Revoked,
        Paused,
        Expired,
        ZeroAmount,
        PayeeNotAllowed,
        PayeeNotVerified,
        OverPayeeLimit,
        OverPerTxCap,
        OverPeriodCap,
        OverBalance
    }

    struct Mandate {
        address owner;
        uint64 expiry;
        bool revoked;
        bool paused;
        address agent;
        uint32 period;
        uint64 periodStart;
        uint128 balance;
        uint128 totalSpent;
        uint128 perTxCap;
        uint128 periodCap;
        uint128 periodSpent;
    }

    struct MandateParams {
        address agent;
        uint128 deposit;
        uint128 perTxCap;
        uint128 periodCap;
        uint32 period; // seconds, e.g. 86400 for a daily cap
        uint64 expiry; // unix seconds
        string label; // shown in the dashboard, emitted only
    }

    struct PayeeState {
        uint128 limit; // lifetime cap for this payee under this mandate; 0 = not allowed
        uint128 spent;
    }

    bytes32 public constant SPEND_TYPEHASH = keccak256(
        "Spend(uint256 mandateId,address payee,uint256 amount,bytes32 resource,bytes32 nonce,uint256 deadline)"
    );
    uint32 public constant MIN_PERIOD = 60;
    uint32 public constant MAX_PERIOD = 365 days;
    uint64 public constant MAX_DURATION = 730 days;

    IERC20 public immutable token;
    IPayeeRegistry public immutable registry;

    uint256 public mandateCount;
    mapping(uint256 id => Mandate) private _mandates;
    mapping(uint256 id => mapping(address payee => PayeeState)) private _payees;
    mapping(uint256 id => address[]) private _payeeList;
    mapping(uint256 id => mapping(address payee => bool)) private _listed;
    mapping(uint256 id => mapping(bytes32 nonce => bool)) public nonceUsed;
    mapping(address owner => uint256[]) private _byOwner;
    mapping(address agent => uint256[]) private _byAgent;

    event MandateCreated(
        uint256 indexed id,
        address indexed owner,
        address indexed agent,
        uint256 deposit,
        uint256 perTxCap,
        uint256 periodCap,
        uint32 period,
        uint64 expiry,
        string label
    );
    event PayeeLimitSet(uint256 indexed id, address indexed payee, uint256 limit);
    event LimitsUpdated(uint256 indexed id, uint256 perTxCap, uint256 periodCap, uint64 expiry);
    event AgentRotated(uint256 indexed id, address indexed oldAgent, address indexed newAgent);
    event ToppedUp(uint256 indexed id, address indexed from, uint256 amount);
    event Withdrawn(uint256 indexed id, uint256 amount);
    event PausedSet(uint256 indexed id, bool paused);
    event Revoked(uint256 indexed id, uint256 refund);
    event Spent(
        uint256 indexed id,
        address indexed payee,
        address indexed agent,
        uint256 amount,
        bytes32 resource,
        bytes32 nonce,
        address submitter
    );

    error NotOwner();
    error ZeroAddress();
    error BadParams();
    error LengthMismatch();
    error SpendRejected(Reason reason);
    error NonceUsed();
    error SignatureExpired();
    error BadSignature();
    error MandateClosed();

    constructor(IERC20 token_, IPayeeRegistry registry_) EIP712("JatahVault", "1") {
        if (address(token_) == address(0) || address(registry_) == address(0)) revert ZeroAddress();
        token = token_;
        registry = registry_;
    }

    // ------------------------------------------------------------------ owner actions

    /// @notice Lock `p.deposit` tUSD8 (approved beforehand) into a new mandate for `p.agent`.
    function createMandate(MandateParams calldata p, address[] calldata payees, uint128[] calldata limits)
        public
        nonReentrant
        returns (uint256 id)
    {
        id = _create(p, payees, limits);
        if (p.deposit > 0) token.safeTransferFrom(msg.sender, address(this), p.deposit);
    }

    /// @notice Same as `createMandate`, with an EIP-2612 permit so the owner needs one transaction.
    function createMandateWithPermit(
        MandateParams calldata p,
        address[] calldata payees,
        uint128[] calldata limits,
        uint256 permitDeadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external returns (uint256) {
        // A front-run permit only burns the signature; the allowance is still there, so do not revert.
        try IERC2612(address(token)).permit(msg.sender, address(this), p.deposit, permitDeadline, v, r, s) {} catch {}
        return createMandate(p, payees, limits);
    }

    function topUp(uint256 id, uint128 amount) external nonReentrant {
        Mandate storage m = _ownedOpen(id);
        if (amount == 0) revert BadParams();
        m.balance += amount;
        emit ToppedUp(id, msg.sender, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    function withdraw(uint256 id, uint128 amount) external nonReentrant {
        Mandate storage m = _ownedOpen(id);
        if (amount == 0 || amount > m.balance) revert BadParams();
        m.balance -= amount;
        emit Withdrawn(id, amount);
        token.safeTransfer(m.owner, amount);
    }

    function setPayeeLimit(uint256 id, address payee, uint128 limit) external {
        _ownedOpen(id);
        _setPayee(id, payee, limit);
    }

    function updateLimits(uint256 id, uint128 perTxCap, uint128 periodCap, uint64 expiry) external {
        Mandate storage m = _ownedOpen(id);
        _checkLimits(perTxCap, periodCap, m.period, expiry);
        m.perTxCap = perTxCap;
        m.periodCap = periodCap;
        m.expiry = expiry;
        emit LimitsUpdated(id, perTxCap, periodCap, expiry);
    }

    /// @notice Replace a lost or leaked agent key. Unused signatures from the old key stop working.
    function rotateAgent(uint256 id, address newAgent) external {
        Mandate storage m = _ownedOpen(id);
        if (newAgent == address(0)) revert ZeroAddress();
        emit AgentRotated(id, m.agent, newAgent);
        m.agent = newAgent;
        _byAgent[newAgent].push(id);
    }

    /// @notice Freeze (or unfreeze) spending without closing the mandate.
    function setPaused(uint256 id, bool paused) external {
        Mandate storage m = _ownedOpen(id);
        m.paused = paused;
        emit PausedSet(id, paused);
    }

    /// @notice Kill switch: close the mandate for good and refund every unspent token in the same tx.
    function revoke(uint256 id) external nonReentrant {
        Mandate storage m = _ownedOpen(id);
        uint128 refund = m.balance;
        m.revoked = true;
        m.balance = 0;
        emit Revoked(id, refund);
        if (refund > 0) token.safeTransfer(m.owner, refund);
    }

    // ------------------------------------------------------------------ agent payments

    /// @notice Pay `payee` from mandate `id` with a `Spend` signed by the mandate's agent.
    ///         Anyone may submit (normally the payee's x402 facilitator, which pays gas).
    function spend(
        uint256 id,
        address payee,
        uint256 amount,
        bytes32 resource,
        bytes32 nonce,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant {
        if (block.timestamp > deadline) revert SignatureExpired();
        Mandate storage m = _mandates[id];
        bytes32 digest = spendDigest(id, payee, amount, resource, nonce, deadline);
        if (m.agent == address(0) || !SignatureChecker.isValidSignatureNow(m.agent, digest, signature)) {
            revert BadSignature();
        }
        _spend(id, m, payee, amount, resource, nonce);
    }

    /// @notice The agent pays directly from its own key (it then pays the gas itself).
    function spendDirect(uint256 id, address payee, uint256 amount, bytes32 resource, bytes32 nonce)
        external
        nonReentrant
    {
        Mandate storage m = _mandates[id];
        if (m.agent == address(0) || msg.sender != m.agent) revert BadSignature();
        _spend(id, m, payee, amount, resource, nonce);
    }

    function _spend(uint256 id, Mandate storage m, address payee, uint256 amount, bytes32 resource, bytes32 nonce)
        private
    {
        if (nonceUsed[id][nonce]) revert NonceUsed();
        (Reason why, uint64 windowStart, uint128 windowSpent) = _check(id, m, payee, amount);
        if (why != Reason.Ok) revert SpendRejected(why);

        uint128 amt = uint128(amount); // safe: amount <= balance (uint128) was checked
        nonceUsed[id][nonce] = true;
        m.periodStart = windowStart;
        m.periodSpent = windowSpent + amt;
        m.balance -= amt;
        m.totalSpent += amt;
        _payees[id][payee].spent += amt;
        emit Spent(id, payee, m.agent, amt, resource, nonce, msg.sender);
        token.safeTransfer(payee, amt);
    }

    // ------------------------------------------------------------------ views

    function spendDigest(uint256 id, address payee, uint256 amount, bytes32 resource, bytes32 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(SPEND_TYPEHASH, id, payee, amount, resource, nonce, deadline)));
    }

    /// @notice Dry run of every policy rule. Agents and facilitators call this before signing or
    ///         submitting, and the dashboard turns the Reason into a plain-language message.
    function canSpend(uint256 id, address payee, uint256 amount) external view returns (Reason why) {
        (why,,) = _check(id, _mandates[id], payee, amount);
    }

    function mandate(uint256 id) external view returns (Mandate memory) {
        return _mandates[id];
    }

    function payeeState(uint256 id, address payee) external view returns (PayeeState memory) {
        return _payees[id][payee];
    }

    function payeesOf(uint256 id) external view returns (address[] memory) {
        return _payeeList[id];
    }

    function mandatesOfOwner(address owner) external view returns (uint256[] memory) {
        return _byOwner[owner];
    }

    function mandatesOfAgent(address agent) external view returns (uint256[] memory) {
        return _byAgent[agent];
    }

    /// @notice What the agent can still spend in the current period (0 when it cannot spend at all).
    function availableNow(uint256 id) external view returns (uint256) {
        Mandate storage m = _mandates[id];
        if (m.owner == address(0) || m.revoked || m.paused || block.timestamp > m.expiry) return 0;
        (, uint128 spentInWindow) = _window(m);
        // the owner may lower the cap below what was already spent this period
        if (spentInWindow >= m.periodCap) return 0;
        uint256 left = m.periodCap - spentInWindow;
        return left < m.balance ? left : m.balance;
    }

    // ------------------------------------------------------------------ internals

    function _create(MandateParams calldata p, address[] calldata payees, uint128[] calldata limits)
        private
        returns (uint256 id)
    {
        if (p.agent == address(0)) revert ZeroAddress();
        _checkLimits(p.perTxCap, p.periodCap, p.period, p.expiry);
        if (p.period < MIN_PERIOD || p.period > MAX_PERIOD) revert BadParams();
        if (payees.length != limits.length) revert LengthMismatch();

        id = ++mandateCount;
        Mandate storage m = _mandates[id];
        m.owner = msg.sender;
        m.agent = p.agent;
        m.expiry = p.expiry;
        m.period = p.period;
        m.periodStart = uint64(block.timestamp);
        m.balance = p.deposit;
        m.perTxCap = p.perTxCap;
        m.periodCap = p.periodCap;
        _byOwner[msg.sender].push(id);
        _byAgent[p.agent].push(id);
        emit MandateCreated(id, msg.sender, p.agent, p.deposit, p.perTxCap, p.periodCap, p.period, p.expiry, p.label);
        for (uint256 i; i < payees.length; ++i) {
            _setPayee(id, payees[i], limits[i]);
        }
    }

    function _checkLimits(uint128 perTxCap, uint128 periodCap, uint32, uint64 expiry) private view {
        if (perTxCap == 0 || periodCap == 0 || perTxCap > periodCap) revert BadParams();
        if (expiry <= block.timestamp || expiry > block.timestamp + MAX_DURATION) revert BadParams();
    }

    function _setPayee(uint256 id, address payee, uint128 limit) private {
        if (payee == address(0)) revert ZeroAddress();
        PayeeState storage ps = _payees[id][payee];
        if (limit != 0 && !_listed[id][payee]) {
            _listed[id][payee] = true;
            _payeeList[id].push(payee);
        }
        ps.limit = limit;
        emit PayeeLimitSet(id, payee, limit);
    }

    function _ownedOpen(uint256 id) private view returns (Mandate storage m) {
        m = _mandates[id];
        if (m.owner != msg.sender) revert NotOwner();
        if (m.revoked) revert MandateClosed();
    }

    /// @dev Rolling window aligned to the creation time: windows are [start + k*period, start + (k+1)*period).
    function _window(Mandate storage m) private view returns (uint64 start, uint128 spentInWindow) {
        start = m.periodStart;
        if (block.timestamp >= uint256(start) + m.period) {
            uint256 elapsed = (block.timestamp - start) / m.period;
            start = uint64(start + elapsed * m.period);
            return (start, 0);
        }
        return (start, m.periodSpent);
    }

    function _check(uint256 id, Mandate storage m, address payee, uint256 amount)
        private
        view
        returns (Reason, uint64, uint128)
    {
        if (m.owner == address(0)) return (Reason.UnknownMandate, 0, 0);
        if (m.revoked) return (Reason.Revoked, 0, 0);
        if (m.paused) return (Reason.Paused, 0, 0);
        if (block.timestamp > m.expiry) return (Reason.Expired, 0, 0);
        if (amount == 0) return (Reason.ZeroAmount, 0, 0);
        PayeeState storage ps = _payees[id][payee];
        if (ps.limit == 0) return (Reason.PayeeNotAllowed, 0, 0);
        if (!registry.isVerified(payee)) return (Reason.PayeeNotVerified, 0, 0);
        if (uint256(ps.spent) + amount > ps.limit) return (Reason.OverPayeeLimit, 0, 0);
        if (amount > m.perTxCap) return (Reason.OverPerTxCap, 0, 0);
        (uint64 start, uint128 spentInWindow) = _window(m);
        if (uint256(spentInWindow) + amount > m.periodCap) return (Reason.OverPeriodCap, 0, 0);
        if (amount > m.balance) return (Reason.OverBalance, 0, 0);
        return (Reason.Ok, start, spentInWindow);
    }
}
