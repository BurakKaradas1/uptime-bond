// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title WitnessLog
/// @notice Hall witness: when an outage opens, phones in the hall try one order each and sign the result.
///         The server records the totals and the SHA-256 of the evidence file (all signed results) here.
/// @dev Evidence only. Not linked to UptimeBond: it never changes a decision or a payment,
///      and if it breaks, payouts do not. Each outage can be recorded once.
contract WitnessLog {
    struct Result {
        uint32 total; // signed results accepted, one per registered phone
        uint32 failed; // of those, results that say the order did not go through
        bytes32 evidenceHash; // SHA-256 of the published evidence file
        uint64 recordedAt;
    }

    address public immutable recorder;
    mapping(uint256 => Result) private _results;

    event WitnessRecorded(uint256 indexed outageId, uint32 total, uint32 failed, bytes32 evidenceHash);

    error NotRecorder();
    error AlreadyRecorded();
    error EmptyHash();
    error FailedAboveTotal();

    constructor(address recorder_) {
        recorder = recorder_ == address(0) ? msg.sender : recorder_;
    }

    function record(uint256 outageId, uint32 total, uint32 failed, bytes32 evidenceHash) external {
        if (msg.sender != recorder) revert NotRecorder();
        if (evidenceHash == bytes32(0)) revert EmptyHash();
        if (failed > total) revert FailedAboveTotal();
        if (_results[outageId].evidenceHash != bytes32(0)) revert AlreadyRecorded();
        _results[outageId] = Result(total, failed, evidenceHash, uint64(block.timestamp));
        emit WitnessRecorded(outageId, total, failed, evidenceHash);
    }

    function resultOf(uint256 outageId) external view returns (Result memory) {
        return _results[outageId];
    }
}
