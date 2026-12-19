// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev Test helper: a customer that refuses every payment.
contract RejectingReceiver {
    receive() external payable {
        revert("no thanks");
    }
}
