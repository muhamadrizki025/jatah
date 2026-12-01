// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title PayeeRegistry
/// @notice Confirmation of Payee for agent payments on Aevum.
///         A merchant registers its address with a display name and the HTTPS endpoint it serves.
///         A verifier (the registry owner) checks the merchant off-chain and marks it Verified.
///         JatahVault only lets agents pay addresses that are Verified here, so a prompt-injected
///         "send money to 0xATTACKER" fails on-chain even if the agent key signs it.
/// @dev Status changes are events, so the full verification history is an on-chain audit trail.
contract PayeeRegistry is Ownable2Step {
    enum Status {
        None,
        Pending,
        Verified,
        Suspended
    }

    struct Payee {
        Status status;
        uint64 updatedAt;
        bytes32 nameHash; // keccak256(bytes(name)), what a payer checks with `confirm`
        string name;
        string endpoint;
    }

    mapping(address payee => Payee) private _payees;
    address[] private _all;

    event PayeeRegistered(address indexed payee, string name, string endpoint);
    event PayeeStatusChanged(address indexed payee, Status status, address indexed by);

    error EmptyName();
    error NameTooLong();
    error UnknownPayee(address payee);
    error AlreadyVerified(address payee);

    constructor(address verifier) Ownable(verifier) {}

    /// @notice Register (or re-register) the caller as a payee. Resets status to Pending,
    ///         so changing your name or endpoint always needs a fresh verification.
    function register(string calldata name, string calldata endpoint) external {
        uint256 len = bytes(name).length;
        if (len == 0) revert EmptyName();
        if (len > 64 || bytes(endpoint).length > 200) revert NameTooLong();
        Payee storage p = _payees[msg.sender];
        if (p.status == Status.None) _all.push(msg.sender);
        p.status = Status.Pending;
        p.updatedAt = uint64(block.timestamp);
        p.nameHash = keccak256(bytes(name));
        p.name = name;
        p.endpoint = endpoint;
        emit PayeeRegistered(msg.sender, name, endpoint);
        emit PayeeStatusChanged(msg.sender, Status.Pending, msg.sender);
    }

    function verify(address payee) external onlyOwner {
        _setStatus(payee, Status.Verified);
    }

    function suspend(address payee) external onlyOwner {
        _setStatus(payee, Status.Suspended);
    }

    function _setStatus(address payee, Status s) private {
        Payee storage p = _payees[payee];
        if (p.status == Status.None) revert UnknownPayee(payee);
        if (s == Status.Verified && p.status == Status.Verified) revert AlreadyVerified(payee);
        p.status = s;
        p.updatedAt = uint64(block.timestamp);
        emit PayeeStatusChanged(payee, s, msg.sender);
    }

    function isVerified(address payee) external view returns (bool) {
        return _payees[payee].status == Status.Verified;
    }

    /// @notice Confirmation of Payee: true only if `payee` is Verified AND its registered name
    ///         is exactly `expectedName`. Wallets and agents call this before paying a new address.
    function confirm(address payee, string calldata expectedName) external view returns (bool) {
        Payee storage p = _payees[payee];
        return p.status == Status.Verified && p.nameHash == keccak256(bytes(expectedName));
    }

    function payeeOf(address payee) external view returns (Payee memory) {
        return _payees[payee];
    }

    function payeeCount() external view returns (uint256) {
        return _all.length;
    }

    function payeeAt(uint256 i) external view returns (address) {
        return _all[i];
    }
}
