// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {JatahVault, IPayeeRegistry} from "../src/JatahVault.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @notice Deploys PayeeRegistry + JatahVault.
///   TOKEN unset  -> also deploys MockUSD8 (local anvil only)
///   TOKEN=0x4565...3483 -> real tUSD8 on Aevum testnet (44005) or a fork of it
///   VERIFIER defaults to the broadcaster.
contract Deploy is Script {
    function run() external {
        address token = vm.envOr("TOKEN", address(0));
        vm.startBroadcast();
        address verifier = vm.envOr("VERIFIER", msg.sender);
        if (token == address(0)) {
            require(block.chainid == 31337, "set TOKEN on a real network");
            token = address(new MockUSD8());
        }
        PayeeRegistry reg = new PayeeRegistry(verifier);
        JatahVault vault = new JatahVault(IERC20(token), IPayeeRegistry(address(reg)));
        vm.stopBroadcast();
        console2.log("TOKEN", token);
        console2.log("REGISTRY", address(reg));
        console2.log("VAULT", address(vault));
        console2.log("BLOCK", block.number);
    }
}
