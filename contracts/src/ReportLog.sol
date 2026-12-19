// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ReportLog
/// @notice Records the fingerprint (SHA-256) of each outage report. The report file itself lives on the website;
///         anyone can hash it again and compare. Not linked to UptimeBond: if reporting breaks, payouts do not.
/// @dev Each part of an outage report can be written once, so a published report cannot be swapped later.
///      Only the publisher may write; otherwise anyone could take a slot first with a wrong hash.
contract ReportLog {
    address public immutable publisher;

    /// @notice outageId => part (1 = right after payout, 2 = five minutes later) => SHA-256 of the report file.
    mapping(uint256 => mapping(uint8 => bytes32)) public reportHash;

    event ReportPublished(uint256 indexed outageId, uint8 indexed part, bytes32 reportHash);

    error NotPublisher();
    error InvalidPart();
    error EmptyHash();
    error AlreadyPublished();

    constructor(address publisher_) {
        publisher = publisher_ == address(0) ? msg.sender : publisher_;
    }

    function publish(uint256 outageId, uint8 part, bytes32 hash) external {
        if (msg.sender != publisher) revert NotPublisher();
        if (part != 1 && part != 2) revert InvalidPart();
        if (hash == bytes32(0)) revert EmptyHash();
        if (reportHash[outageId][part] != bytes32(0)) revert AlreadyPublished();
        reportHash[outageId][part] = hash;
        emit ReportPublished(outageId, part, hash);
    }
}
