// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title Shared interface. Changing a name here breaks the watchers, the server and the screens.
interface IUptimeBond {
    enum Status {
        None,
        Open,
        Down,
        Rejected,
        Expired
    }

    struct Outage {
        Status status;
        bool recovered;
        uint64 openedAt;
        uint8 downVotes;
        uint8 upVotes;
        uint32 customerCount; // registered when the outage opened; only they are paid
        uint32 nextIndex; // customers processed so far
        uint256 amountEach;
    }

    event BondFunded(uint256 amount, uint256 lockUntil);
    event BondWithdrawn(uint256 amount);
    event WatcherRegistered(address indexed watcher, uint256 stake);
    event CustomersRegistered(uint256 added, uint256 total);
    event OutageOpened(uint256 indexed outageId, address indexed watcher, uint256 customerCount);
    event VoteCast(uint256 indexed outageId, address indexed watcher, bool isDown);
    event OutageDecided(uint256 indexed outageId, bool isDown, uint256 customerCount, uint256 amountEach);
    event OutageExpired(uint256 indexed outageId);
    event WatcherSlashed(uint256 indexed outageId, address indexed watcher, uint256 amount);
    event Paid(uint256 indexed outageId, address indexed customer, uint256 amount);
    event PaymentFailed(uint256 indexed outageId, address indexed customer, uint256 amount);
    event RecoveryConfirmed(uint256 indexed outageId);

    // Company
    function fundBond(uint256 lockUntil) external payable;
    function withdrawBond() external;

    // Watchers
    function registerWatcher() external payable;
    function withdrawWatcherBond() external;
    function vote(uint256 outageId, bool isDown) external;
    function confirmRecovery(uint256 outageId) external;

    // Registration server
    function registerBatch(address[] calldata customers) external;

    // Anyone
    function payBatch(uint256 outageId, uint256 maxCount) external;
    function closeExpired(uint256 outageId) external;

    // Views
    function bond() external view returns (uint256);
    function lockUntil() external view returns (uint256);
    function customerPool() external view returns (uint256);
    function customerCount() external view returns (uint256);
    function isCustomer(address account) external view returns (bool);
    function watcherStake(address watcher) external view returns (uint256);
    function nextOutageId() external view returns (uint256);
    function getOutage(uint256 outageId) external view returns (Outage memory);
}
