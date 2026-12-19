// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IUptimeBond} from "./IUptimeBond.sol";

/// @title UptimeBond
/// @notice The company locks a bond. Three pre-approved watchers vote on outages.
///         When two of them say "down", everyone registered before the outage opened is paid from the bond.
contract UptimeBond is IUptimeBond {
    uint256 public constant MAX_CUSTOMERS = 150;
    uint256 public constant VOTE_WINDOW = 60 seconds;
    uint256 public constant QUORUM = 2;
    /// @dev Gas forwarded to each customer. Enough for a plain wallet, too little to grief the batch.
    uint256 public constant PAY_GAS = 30_000;
    /// @dev Longest lock from now. Stops a lock in milliseconds from freezing the bond for ever.
    uint256 public constant MAX_LOCK = 365 days;
    uint256 public constant WATCHER_COUNT = 3;

    address public immutable company;
    address public immutable server;
    /// @notice Fixed payout per customer for each "down" decision.
    uint256 public immutable payoutEach;
    /// @notice Cut from a watcher's stake when it votes against the decision.
    uint256 public immutable slashAmount;
    /// @notice A watcher registers with enough stake for this many slashes.
    uint256 public constant MIN_SLASHES = 5;

    uint256 public bond;
    uint256 public lockUntil;
    uint256 public customerPool;
    /// @notice Money set aside for decided outages and not yet sent.
    uint256 public reserved;
    uint256 public nextOutageId = 1;

    address[] private _customers;
    mapping(address => bool) public isCustomer;

    address[] private _watchers;
    mapping(address => bool) public isWatcher;
    mapping(address => uint256) public watcherStake;
    mapping(address => bool) public watcherWithdrawn;
    /// @notice When a watcher may take its stake back: the company's lock at the watcher's first registration.
    ///         Later extensions by the company do not move it, on purpose: otherwise the company could hold
    ///         a watcher's stake for ever. The cost is that watchers may leave before an extended lock ends.
    mapping(address => uint256) public watcherUnlockAt;
    mapping(address => bool) private _watcherJoined;

    mapping(uint256 => Outage) private _outages;
    /// @dev 0 = no vote, 1 = down, 2 = up.
    mapping(uint256 => mapping(address => uint8)) public voteOf;
    mapping(uint256 => mapping(address => bool)) public confirmedRecovery;
    mapping(uint256 => uint256) public recoveryCount;

    bool private _locked;

    error NotCompany();
    error NotServer();
    error NotWatcher();
    error NotEnoughStake();
    error LockCannotShrink();
    error BondLocked();
    error OutageInProgress();
    error PaymentPending();
    error WrongOutage();
    error MustOpenWithDown();
    error AlreadyVoted();
    error VotingClosed();
    error NotExpired();
    error NotDown();
    error AlreadyRecovered();
    error TransferFailed();
    error Reentrancy();
    error InvalidLock();
    error BondNotLocked();
    error InvalidConfig();

    modifier onlyCompany() {
        if (msg.sender != company) revert NotCompany();
        _;
    }

    modifier onlyActiveWatcher() {
        if (!isWatcher[msg.sender] || watcherWithdrawn[msg.sender]) revert NotWatcher();
        // A watcher must be able to pay for a wrong vote before it may vote.
        if (watcherStake[msg.sender] < slashAmount) revert NotEnoughStake();
        _;
    }

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(address server_, address[] memory watchers_, uint256 payoutEach_, uint256 slashAmount_) {
        if (slashAmount_ == 0) revert InvalidConfig();
        if (server_ == address(0) || watchers_.length != WATCHER_COUNT) revert InvalidConfig();
        company = msg.sender;
        server = server_;
        payoutEach = payoutEach_;
        slashAmount = slashAmount_;
        for (uint256 i = 0; i < watchers_.length; i++) {
            address w = watchers_[i];
            if (w == address(0) || isWatcher[w]) revert InvalidConfig();
            isWatcher[w] = true;
            _watchers.push(w);
        }
    }

    /// @notice Stake a watcher needs to register.
    function minWatcherStake() public view returns (uint256) {
        return slashAmount * MIN_SLASHES;
    }

    // ---------------------------------------------------------------- Company

    function fundBond(uint256 newLockUntil) external payable onlyCompany {
        if (newLockUntil < lockUntil) revert LockCannotShrink();
        if (newLockUntil <= block.timestamp || newLockUntil > block.timestamp + MAX_LOCK) revert InvalidLock();
        lockUntil = newLockUntil;
        bond += msg.value;
        emit BondFunded(msg.value, newLockUntil);
    }

    function withdrawBond() external onlyCompany nonReentrant {
        if (block.timestamp < lockUntil) revert BondLocked();
        if (_hasOpenOutage()) revert OutageInProgress();
        if (reserved != 0) revert PaymentPending();
        uint256 amount = bond;
        bond = 0;
        emit BondWithdrawn(amount);
        _send(company, amount);
    }

    // --------------------------------------------------------------- Watchers

    function registerWatcher() external payable {
        if (!isWatcher[msg.sender] || watcherWithdrawn[msg.sender]) revert NotWatcher();
        uint256 stake = watcherStake[msg.sender] + msg.value;
        if (stake < minWatcherStake()) revert NotEnoughStake();
        watcherStake[msg.sender] = stake;
        if (!_watcherJoined[msg.sender]) {
            // Without a running lock the exit date would already be over and the watcher could leave at any time.
            if (lockUntil <= block.timestamp) revert BondNotLocked();
            _watcherJoined[msg.sender] = true;
            watcherUnlockAt[msg.sender] = lockUntil;
        }
        emit WatcherRegistered(msg.sender, stake);
    }

    function withdrawWatcherBond() external nonReentrant {
        if (!isWatcher[msg.sender] || watcherWithdrawn[msg.sender]) revert NotWatcher();
        if (block.timestamp < watcherUnlockAt[msg.sender]) revert BondLocked();
        if (_hasOpenOutage()) revert OutageInProgress();
        uint256 amount = watcherStake[msg.sender];
        watcherStake[msg.sender] = 0;
        watcherWithdrawn[msg.sender] = true;
        _send(msg.sender, amount);
    }

    function vote(uint256 outageId, bool isDown) external onlyActiveWatcher {
        if (outageId == nextOutageId) {
            _openOutage(outageId, isDown);
            return;
        }
        if (outageId == 0 || outageId > nextOutageId) revert WrongOutage();

        Outage storage o = _outages[outageId];
        if (o.status != Status.Open) revert VotingClosed();
        if (block.timestamp >= o.openedAt + VOTE_WINDOW) revert VotingClosed();
        if (voteOf[outageId][msg.sender] != 0) revert AlreadyVoted();

        _recordVote(outageId, o, isDown);
        if (o.downVotes >= QUORUM) {
            _slashDissenters(outageId, true); // first, so the cut money joins this payout
            _decideDown(outageId, o);
        } else if (o.upVotes >= QUORUM) {
            _slashDissenters(outageId, false);
            o.status = Status.Rejected;
            emit OutageDecided(outageId, false, o.customerCount, 0);
        }
    }

    function confirmRecovery(uint256 outageId) external onlyActiveWatcher {
        Outage storage o = _outages[outageId];
        if (o.status != Status.Down) revert NotDown();
        if (o.recovered) revert AlreadyRecovered();
        if (confirmedRecovery[outageId][msg.sender]) revert AlreadyVoted();
        confirmedRecovery[outageId][msg.sender] = true;
        if (++recoveryCount[outageId] >= QUORUM) {
            o.recovered = true;
            emit RecoveryConfirmed(outageId);
        }
    }

    // ---------------------------------------------------- Registration server

    function registerBatch(address[] calldata customers) external {
        if (msg.sender != server) revert NotServer();
        uint256 added;
        for (uint256 i = 0; i < customers.length; i++) {
            if (_customers.length >= MAX_CUSTOMERS) break;
            address c = customers[i];
            if (c == address(0) || isCustomer[c]) continue;
            isCustomer[c] = true;
            _customers.push(c);
            added++;
        }
        emit CustomersRegistered(added, _customers.length);
    }

    // ----------------------------------------------------------------- Anyone

    function payBatch(uint256 outageId, uint256 maxCount) external nonReentrant {
        Outage storage o = _outages[outageId];
        if (o.status != Status.Down) revert NotDown();
        uint256 start = o.nextIndex;
        uint256 remaining = o.customerCount - start;
        if (maxCount > remaining) maxCount = remaining; // no overflow, even for type(uint256).max
        if (maxCount == 0) return;
        uint256 end = start + maxCount;

        uint256 amount = o.amountEach;
        // Move the queue and release the reservation before any external call.
        o.nextIndex = uint32(end);
        reserved -= amount * (end - start);

        for (uint256 i = start; i < end; i++) {
            address customer = _customers[i];
            (bool ok,) = customer.call{value: amount, gas: PAY_GAS}("");
            if (ok) {
                emit Paid(outageId, customer, amount);
            } else {
                customerPool += amount;
                emit PaymentFailed(outageId, customer, amount);
            }
        }
    }

    function closeExpired(uint256 outageId) external {
        Outage storage o = _outages[outageId];
        if (o.status != Status.Open || block.timestamp < o.openedAt + VOTE_WINDOW) revert NotExpired();
        o.status = Status.Expired;
        emit OutageExpired(outageId);
    }

    // ------------------------------------------------------------------ Views

    function customerCount() external view returns (uint256) {
        return _customers.length;
    }

    function customerAt(uint256 index) external view returns (address) {
        return _customers[index];
    }

    function getOutage(uint256 outageId) external view returns (Outage memory) {
        return _outages[outageId];
    }

    // --------------------------------------------------------------- Internal

    function _openOutage(uint256 outageId, bool isDown) private {
        if (!isDown) revert MustOpenWithDown();
        uint256 last = outageId - 1;
        if (last != 0) {
            Outage storage prev = _outages[last];
            if (prev.status == Status.Open) {
                if (block.timestamp < prev.openedAt + VOTE_WINDOW) revert OutageInProgress();
                prev.status = Status.Expired;
                emit OutageExpired(last);
            } else if (prev.status == Status.Down && !prev.recovered) {
                revert OutageInProgress();
            }
        }

        nextOutageId = outageId + 1;
        Outage storage o = _outages[outageId];
        o.status = Status.Open;
        o.openedAt = uint64(block.timestamp);
        o.customerCount = uint32(_customers.length);
        emit OutageOpened(outageId, msg.sender, _customers.length);
        _recordVote(outageId, o, true);
    }

    function _recordVote(uint256 outageId, Outage storage o, bool isDown) private {
        voteOf[outageId][msg.sender] = isDown ? 1 : 2;
        if (isDown) o.downVotes++;
        else o.upVotes++;
        emit VoteCast(outageId, msg.sender, isDown);
    }

    /// @dev Watchers who voted against the decision lose `slashAmount` to the customer pool.
    ///      Watchers who did not vote are not punished. Votes after the decision are rejected, so they cannot be slashed.
    function _slashDissenters(uint256 outageId, bool decidedDown) private {
        uint8 wrong = decidedDown ? 2 : 1;
        for (uint256 i = 0; i < _watchers.length; i++) {
            address w = _watchers[i];
            if (voteOf[outageId][w] != wrong) continue;
            // Voting required stake >= slashAmount, and nothing else cuts the stake while an outage is open.
            uint256 cut = watcherStake[w] < slashAmount ? watcherStake[w] : slashAmount;
            watcherStake[w] -= cut;
            customerPool += cut;
            emit WatcherSlashed(outageId, w, cut);
        }
    }

    function _decideDown(uint256 outageId, Outage storage o) private {
        o.status = Status.Down;
        uint256 count = o.customerCount;
        uint256 each;
        if (count != 0) {
            uint256 available = customerPool + bond;
            each = payoutEach;
            if (each * count > available) each = available / count;
            uint256 total = each * count;
            // Use the customer pool first, then the company bond.
            uint256 fromPool = total < customerPool ? total : customerPool;
            customerPool -= fromPool;
            bond -= total - fromPool;
            reserved += total;
        }
        o.amountEach = each;
        if (each == 0) o.nextIndex = o.customerCount; // nothing to pay
        emit OutageDecided(outageId, true, count, each);
    }

    function _hasOpenOutage() private view returns (bool) {
        uint256 last = nextOutageId - 1;
        return last != 0 && _outages[last].status == Status.Open;
    }

    function _send(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
