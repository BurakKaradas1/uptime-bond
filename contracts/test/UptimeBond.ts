import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox-viem/network-helpers";
import { expect } from "chai";
import hre from "hardhat";
import { getAddress, parseEther, zeroAddress, type Address } from "viem";

const PAYOUT = parseEther("0.01");
const SLASH = parseEther("0.1");
const MIN_STAKE = SLASH * 5n;
const DAY = 24n * 60n * 60n;

enum Status {
  None,
  Open,
  Down,
  Rejected,
  Expired,
}

/** Deterministic, never-used addresses for registering many customers. */
function makeCustomers(n: number, offset = 0): Address[] {
  return Array.from({ length: n }, (_, i) =>
    getAddress(`0x${(0x1000 + offset + i).toString(16).padStart(40, "0")}`),
  );
}

/** Just deployed: no lock and no registered watcher yet. */
async function freshFixture() {
  const [company, server, w1, w2, w3, stranger] = await hre.viem.getWalletClients();
  const publicClient = await hre.viem.getPublicClient();
  const bond = await hre.viem.deployContract("UptimeBond", [
    server.account.address,
    [w1.account.address, w2.account.address, w3.account.address],
    PAYOUT,
    SLASH,
  ]);
  const as = async (wallet: typeof company) =>
    hre.viem.getContractAt("UptimeBond", bond.address, { client: { wallet } });

  const asServer = await as(server);
  const asW1 = await as(w1);
  const asW2 = await as(w2);
  const asW3 = await as(w3);
  const asStranger = await as(stranger);

  return { bond, company, server, w1, w2, w3, stranger, publicClient, asServer, asW1, asW2, asW3, asStranger };
}

/** Locked for a day but still empty, with three registered watchers. */
async function deployFixture() {
  const f = await freshFixture();
  await f.bond.write.fundBond([BigInt(await time.latest()) + DAY]);
  for (const w of [f.asW1, f.asW2, f.asW3]) await w.write.registerWatcher({ value: MIN_STAKE });
  return f;
}

/** Funded bond (locked for a day) with `n` registered customers. */
async function readyFixture() {
  const f = await deployFixture();
  const lock = BigInt(await time.latest()) + DAY;
  await f.bond.write.fundBond([lock], { value: parseEther("5") });
  await f.asServer.write.registerBatch([makeCustomers(3)]);
  return { ...f, lock };
}

async function downFixture() {
  const f = await readyFixture();
  await f.asW1.write.vote([1n, true]);
  await f.asW2.write.vote([1n, true]);
  return f;
}

describe("UptimeBond", () => {
  describe("bond", () => {
    it("locks the bond and only lets the lock grow", async () => {
      const { bond, lock } = await loadFixture(readyFixture);
      expect(await bond.read.bond()).to.equal(parseEther("5"));
      expect(await bond.read.lockUntil()).to.equal(lock);
      await expect(bond.write.fundBond([lock - 1n], { value: 1n })).to.be.rejectedWith("LockCannotShrink");
      await bond.write.fundBond([lock + DAY], { value: parseEther("1") });
      expect(await bond.read.lockUntil()).to.equal(lock + DAY);
      expect(await bond.read.bond()).to.equal(parseEther("6"));
    });

    it("only the company funds and withdraws", async () => {
      const { asStranger } = await loadFixture(readyFixture);
      await expect(asStranger.write.fundBond([0n], { value: 1n })).to.be.rejectedWith("NotCompany");
      await expect(asStranger.write.withdrawBond()).to.be.rejectedWith("NotCompany");
    });

    it("cannot be withdrawn before the lock ends", async () => {
      const { bond } = await loadFixture(readyFixture);
      await expect(bond.write.withdrawBond()).to.be.rejectedWith("BondLocked");
    });

    it("cannot be withdrawn while a payment is pending, then can", async () => {
      const { bond, company, publicClient, lock } = await loadFixture(downFixture);
      await time.increaseTo(lock);
      await expect(bond.write.withdrawBond()).to.be.rejectedWith("PaymentPending");
      await bond.write.payBatch([1n, 10n]);
      const before = await publicClient.getBalance({ address: company.account.address });
      await bond.write.withdrawBond();
      expect(await bond.read.bond()).to.equal(0n);
      const after = await publicClient.getBalance({ address: company.account.address });
      expect(after > before).to.equal(true);
    });

    it("an open outage blocks withdrawal right after the lock ends", async () => {
      const { bond, asW1, lock } = await loadFixture(readyFixture);
      await time.increaseTo(lock - 5n);
      await asW1.write.vote([1n, true]);
      await time.increaseTo(lock + 1n);
      await expect(bond.write.withdrawBond()).to.be.rejectedWith("OutageInProgress");
    });
  });

  describe("registration", () => {
    it("only the server registers customers", async () => {
      const { asStranger } = await loadFixture(deployFixture);
      await expect(asStranger.write.registerBatch([makeCustomers(1)])).to.be.rejectedWith("NotServer");
    });

    it("silently skips duplicates and the zero address", async () => {
      const { bond, asServer } = await loadFixture(deployFixture);
      const [a, b] = makeCustomers(2);
      await asServer.write.registerBatch([[a, a, zeroAddress, b]]);
      await asServer.write.registerBatch([[b]]);
      expect(await bond.read.customerCount()).to.equal(2n);
      expect(await bond.read.isCustomer([a])).to.equal(true);
      expect(await bond.read.isCustomer([zeroAddress])).to.equal(false);
    });

    it("stops at 150 customers without failing the batch", async () => {
      const { bond, asServer } = await loadFixture(deployFixture);
      await asServer.write.registerBatch([makeCustomers(100)]);
      await asServer.write.registerBatch([makeCustomers(100, 100)]);
      expect(await bond.read.customerCount()).to.equal(150n);
      const events = await bond.getEvents.CustomersRegistered();
      expect(events[0].args.added).to.equal(50n);
      expect(events[0].args.total).to.equal(150n);
    });
  });

  describe("voting", () => {
    it("only registered watchers with enough stake vote", async () => {
      const { asStranger, w1, w2, w3, server } = await loadFixture(readyFixture);
      await expect(asStranger.write.vote([1n, true])).to.be.rejectedWith("NotWatcher");
      await expect(asStranger.write.registerWatcher({ value: MIN_STAKE })).to.be.rejectedWith("NotWatcher");

      const bond = await hre.viem.deployContract("UptimeBond", [
        server.account.address,
        [w1.account.address, w2.account.address, w3.account.address],
        PAYOUT,
        SLASH,
      ]);
      const asW1 = await hre.viem.getContractAt("UptimeBond", bond.address, { client: { wallet: w1 } });
      await expect(asW1.write.registerWatcher({ value: MIN_STAKE - 1n })).to.be.rejectedWith("NotEnoughStake");
      await expect(asW1.write.vote([1n, true])).to.be.rejectedWith("NotEnoughStake");
    });

    it("the first down vote opens an outage with nextOutageId", async () => {
      const { bond, asW1 } = await loadFixture(readyFixture);
      expect(await bond.read.nextOutageId()).to.equal(1n);
      await asW1.write.vote([1n, true]);
      expect(await bond.read.nextOutageId()).to.equal(2n);
      const o = await bond.read.getOutage([1n]);
      expect(o.status).to.equal(Status.Open);
      expect(o.downVotes).to.equal(1);
      expect(o.customerCount).to.equal(3);
    });

    it("an up vote cannot open an outage", async () => {
      const { asW1 } = await loadFixture(readyFixture);
      await expect(asW1.write.vote([1n, false])).to.be.rejectedWith("MustOpenWithDown");
    });

    it("rejects old and future outage numbers", async () => {
      const { asW1, asW2 } = await loadFixture(readyFixture);
      await expect(asW1.write.vote([0n, true])).to.be.rejectedWith("WrongOutage");
      await expect(asW1.write.vote([5n, true])).to.be.rejectedWith("WrongOutage");
      await asW1.write.vote([1n, true]);
      await asW2.write.vote([1n, false]);
      await expect(asW2.write.vote([2n, true])).to.be.rejectedWith("OutageInProgress");
    });

    it("allows one vote per watcher per outage", async () => {
      const { asW1 } = await loadFixture(readyFixture);
      await asW1.write.vote([1n, true]);
      await expect(asW1.write.vote([1n, true])).to.be.rejectedWith("AlreadyVoted");
      await expect(asW1.write.vote([1n, false])).to.be.rejectedWith("AlreadyVoted");
    });

    it("a second down vote decides and reserves the payout", async () => {
      const { bond } = await loadFixture(downFixture);
      const o = await bond.read.getOutage([1n]);
      expect(o.status).to.equal(Status.Down);
      expect(o.amountEach).to.equal(PAYOUT);
      expect(await bond.read.reserved()).to.equal(PAYOUT * 3n);
      expect(await bond.read.bond()).to.equal(parseEther("5") - PAYOUT * 3n);
      const [decided] = await bond.getEvents.OutageDecided();
      expect(decided.args.isDown).to.equal(true);
    });

    it("rejects votes after the decision", async () => {
      const { asW3 } = await loadFixture(downFixture);
      await expect(asW3.write.vote([1n, false])).to.be.rejectedWith("VotingClosed");
    });

    it("two up votes close the outage without payment", async () => {
      const { bond, asW1, asW2, asW3 } = await loadFixture(readyFixture);
      await asW1.write.vote([1n, true]);
      await asW2.write.vote([1n, false]);
      await asW3.write.vote([1n, false]);
      const o = await bond.read.getOutage([1n]);
      expect(o.status).to.equal(Status.Rejected);
      expect(await bond.read.reserved()).to.equal(0n);
      // No recovery needed: a new outage can open right away.
      await asW1.write.vote([2n, true]);
      expect((await bond.read.getOutage([2n])).status).to.equal(Status.Open);
    });

    it("pays only customers registered before the outage opened", async () => {
      const { bond, asW1, asW2, asServer } = await loadFixture(readyFixture);
      await asW1.write.vote([1n, true]);
      await asServer.write.registerBatch([makeCustomers(2, 500)]);
      await asW2.write.vote([1n, true]);
      expect((await bond.read.getOutage([1n])).customerCount).to.equal(3);
      expect(await bond.read.reserved()).to.equal(PAYOUT * 3n);
    });
  });

  describe("expiry", () => {
    it("closes an undecided outage after 60 seconds without payment", async () => {
      const { bond, asW1, asW2, asStranger } = await loadFixture(readyFixture);
      await asW1.write.vote([1n, true]);
      await expect(asStranger.write.closeExpired([1n])).to.be.rejectedWith("NotExpired");
      await time.increase(60);
      await expect(asW2.write.vote([1n, true])).to.be.rejectedWith("VotingClosed");
      await asStranger.write.closeExpired([1n]);
      expect((await bond.read.getOutage([1n])).status).to.equal(Status.Expired);
      expect(await bond.read.reserved()).to.equal(0n);
      await expect(asStranger.write.closeExpired([1n])).to.be.rejectedWith("NotExpired");
    });

    it("a new outage can open after expiry, even if nobody closed the old one", async () => {
      const { bond, asW1, asW2 } = await loadFixture(readyFixture);
      await asW1.write.vote([1n, true]);
      await time.increase(60);
      await asW2.write.vote([2n, true]);
      expect((await bond.read.getOutage([1n])).status).to.equal(Status.Expired);
      expect((await bond.read.getOutage([2n])).status).to.equal(Status.Open);
    });
  });

  describe("recovery", () => {
    it("blocks a new outage until two watchers confirm recovery", async () => {
      const { bond, asW1, asW2, asW3 } = await loadFixture(downFixture);
      await expect(asW3.write.vote([2n, true])).to.be.rejectedWith("OutageInProgress");
      await asW1.write.confirmRecovery([1n]);
      await expect(asW1.write.confirmRecovery([1n])).to.be.rejectedWith("AlreadyVoted");
      await expect(asW3.write.vote([2n, true])).to.be.rejectedWith("OutageInProgress");
      await asW2.write.confirmRecovery([1n]);
      expect((await bond.read.getOutage([1n])).recovered).to.equal(true);
      await expect(asW3.write.confirmRecovery([1n])).to.be.rejectedWith("AlreadyRecovered");
      await asW3.write.vote([2n, true]);
      expect((await bond.read.getOutage([2n])).status).to.equal(Status.Open);
    });

    it("only applies to a down outage", async () => {
      const { asW1 } = await loadFixture(readyFixture);
      await expect(asW1.write.confirmRecovery([1n])).to.be.rejectedWith("NotDown");
    });
  });

  describe("payment", () => {
    it("pays every customer once, in batches", async () => {
      const { bond, asStranger, publicClient } = await loadFixture(downFixture);
      const customers = makeCustomers(3);
      await asStranger.write.payBatch([1n, 2n]);
      expect((await bond.read.getOutage([1n])).nextIndex).to.equal(2);
      await asStranger.write.payBatch([1n, 2n]);
      await asStranger.write.payBatch([1n, 2n]); // nothing left: no double payment
      for (const c of customers) {
        expect(await publicClient.getBalance({ address: c })).to.equal(PAYOUT);
      }
      expect(await bond.read.reserved()).to.equal(0n);
      expect(await bond.getEvents.Paid({}, { fromBlock: 0n })).to.have.length(3);
    });

    it("cannot pay an outage that is not down", async () => {
      const { asStranger, asW1 } = await loadFixture(readyFixture);
      await expect(asStranger.write.payBatch([1n, 10n])).to.be.rejectedWith("NotDown");
      await asW1.write.vote([1n, true]);
      await expect(asStranger.write.payBatch([1n, 10n])).to.be.rejectedWith("NotDown");
    });

    it("a refusing customer does not stop the others; the money goes to the pool", async () => {
      const f = await loadFixture(deployFixture);
      const rejecter = await hre.viem.deployContract("RejectingReceiver");
      const [a, b] = makeCustomers(2);
      await f.bond.write.fundBond([BigInt(await time.latest()) + DAY], { value: parseEther("1") });
      await f.asServer.write.registerBatch([[a, rejecter.address, b]]);
      await f.asW1.write.vote([1n, true]);
      await f.asW2.write.vote([1n, true]);
      await f.bond.write.payBatch([1n, 10n]);

      expect(await f.publicClient.getBalance({ address: a })).to.equal(PAYOUT);
      expect(await f.publicClient.getBalance({ address: b })).to.equal(PAYOUT);
      expect(await f.publicClient.getBalance({ address: rejecter.address })).to.equal(0n);
      expect(await f.bond.read.customerPool()).to.equal(PAYOUT);
      const failed = await f.bond.getEvents.PaymentFailed();
      expect(failed).to.have.length(1);
      expect(failed[0].args.customer).to.equal(getAddress(rejecter.address));
    });

    it("splits the money equally when the bond is too small", async () => {
      const f = await loadFixture(deployFixture);
      await f.bond.write.fundBond([BigInt(await time.latest()) + DAY], { value: PAYOUT * 3n });
      await f.asServer.write.registerBatch([makeCustomers(4)]);
      await f.asW1.write.vote([1n, true]);
      await f.asW2.write.vote([1n, true]);
      const each = (PAYOUT * 3n) / 4n;
      expect((await f.bond.read.getOutage([1n])).amountEach).to.equal(each);
      await f.bond.write.payBatch([1n, 10n]);
      for (const c of makeCustomers(4)) {
        expect(await f.publicClient.getBalance({ address: c })).to.equal(each);
      }
    });

    it("uses the customer pool before the bond", async () => {
      const f = await loadFixture(deployFixture);
      const rejecter = await hre.viem.deployContract("RejectingReceiver");
      const [a] = makeCustomers(1);
      await f.bond.write.fundBond([BigInt(await time.latest()) + DAY], { value: parseEther("1") });
      await f.asServer.write.registerBatch([[a, rejecter.address]]);
      // Outage 1: the rejecting customer's share goes to the pool.
      await f.asW1.write.vote([1n, true]);
      await f.asW2.write.vote([1n, true]);
      await f.bond.write.payBatch([1n, 10n]);
      await f.asW1.write.confirmRecovery([1n]);
      await f.asW2.write.confirmRecovery([1n]);
      expect(await f.bond.read.customerPool()).to.equal(PAYOUT);
      const bondBefore = await f.bond.read.bond();
      // Outage 2: needs 2 × PAYOUT, one comes from the pool.
      await f.asW1.write.vote([2n, true]);
      await f.asW2.write.vote([2n, true]);
      expect(await f.bond.read.customerPool()).to.equal(0n);
      expect(await f.bond.read.bond()).to.equal(bondBefore - PAYOUT);
    });

    it("decides without payment when nobody is registered", async () => {
      const f = await loadFixture(deployFixture);
      await f.bond.write.fundBond([BigInt(await time.latest()) + DAY], { value: parseEther("1") });
      await f.asW1.write.vote([1n, true]);
      await f.asW2.write.vote([1n, true]);
      const o = await f.bond.read.getOutage([1n]);
      expect(o.status).to.equal(Status.Down);
      expect(o.amountEach).to.equal(0n);
      expect(await f.bond.read.reserved()).to.equal(0n);
      await f.bond.write.payBatch([1n, 10n]);
      expect(await f.bond.getEvents.Paid()).to.have.length(0);
    });

    it("decides without payment when the bond is empty", async () => {
      const f = await loadFixture(deployFixture);
      await f.asServer.write.registerBatch([makeCustomers(2)]);
      await f.asW1.write.vote([1n, true]);
      await f.asW2.write.vote([1n, true]);
      expect((await f.bond.read.getOutage([1n])).amountEach).to.equal(0n);
      await f.bond.write.payBatch([1n, 10n]);
      expect(await f.publicClient.getBalance({ address: makeCustomers(1)[0] })).to.equal(0n);
    });
  });

  describe("watcher stake", () => {
    /** Real order: the company funds first, then the watchers register. */
    async function fundedThenWatchersFixture() {
      const [, server, w1, w2, w3] = await hre.viem.getWalletClients();
      const bond = await hre.viem.deployContract("UptimeBond", [
        server.account.address,
        [w1.account.address, w2.account.address, w3.account.address],
        PAYOUT,
        SLASH,
      ]);
      const lock = BigInt(await time.latest()) + DAY;
      await bond.write.fundBond([lock], { value: parseEther("1") });
      const asW1 = await hre.viem.getContractAt("UptimeBond", bond.address, { client: { wallet: w1 } });
      await asW1.write.registerWatcher({ value: MIN_STAKE });
      return { bond, asW1, w1, lock };
    }

    it("is returned after the lock ends, and the watcher cannot vote again", async () => {
      const { bond, asW1, w1, lock } = await loadFixture(fundedThenWatchersFixture);
      expect(await bond.read.watcherUnlockAt([w1.account.address])).to.equal(lock);
      await expect(asW1.write.withdrawWatcherBond()).to.be.rejectedWith("BondLocked");
      await time.increaseTo(lock);
      await asW1.write.withdrawWatcherBond();
      expect(await bond.read.watcherStake([w1.account.address])).to.equal(0n);
      await expect(asW1.write.vote([1n, true])).to.be.rejectedWith("NotWatcher");
      await expect(asW1.write.registerWatcher({ value: MIN_STAKE })).to.be.rejectedWith("NotWatcher");
    });

    it("the company extending its lock does not hold the watcher's stake", async () => {
      const { bond, asW1, w1, lock } = await loadFixture(fundedThenWatchersFixture);
      await bond.write.fundBond([lock + 30n * DAY]); // no money, only a longer lock
      await asW1.write.registerWatcher({ value: 1n }); // a top-up keeps the first date
      expect(await bond.read.watcherUnlockAt([w1.account.address])).to.equal(lock);
      await time.increaseTo(lock);
      await asW1.write.withdrawWatcherBond();
      expect(await bond.read.watcherStake([w1.account.address])).to.equal(0n);
    });
  });

  describe("review fixes", () => {
    it("a watcher cannot register before the bond is locked", async () => {
      const { bond, w1, asW1 } = await loadFixture(freshFixture);
      await expect(asW1.write.registerWatcher({ value: MIN_STAKE })).to.be.rejectedWith("BondNotLocked");
      const lock = BigInt(await time.latest()) + DAY;
      await bond.write.fundBond([lock], { value: parseEther("1") });
      await asW1.write.registerWatcher({ value: MIN_STAKE });
      expect(await bond.read.watcherUnlockAt([w1.account.address])).to.equal(lock);
      await expect(asW1.write.withdrawWatcherBond()).to.be.rejectedWith("BondLocked");
    });

    it("a watcher cannot join after the lock ended, but a registered one can still top up", async () => {
      const { bond, w2, asW1, asW2 } = await loadFixture(freshFixture);
      const lock = BigInt(await time.latest()) + DAY;
      await bond.write.fundBond([lock], { value: parseEther("1") });
      await asW2.write.registerWatcher({ value: MIN_STAKE });
      await time.increaseTo(lock);
      await expect(asW1.write.registerWatcher({ value: MIN_STAKE })).to.be.rejectedWith("BondNotLocked");
      await asW2.write.registerWatcher({ value: 1n });
      expect(await bond.read.watcherStake([w2.account.address])).to.equal(MIN_STAKE + 1n);
    });

    it("rejects a lock in the past or now", async () => {
      const { bond } = await loadFixture(freshFixture);
      const now = BigInt(await time.latest());
      await expect(bond.write.fundBond([0n], { value: 1n })).to.be.rejectedWith("InvalidLock");
      await expect(bond.write.fundBond([now], { value: 1n })).to.be.rejectedWith("InvalidLock");
    });

    it("rejects a lock further than 365 days (e.g. milliseconds by mistake)", async () => {
      const { bond } = await loadFixture(deployFixture);
      const now = BigInt(await time.latest());
      await expect(bond.write.fundBond([now * 1000n], { value: 1n })).to.be.rejectedWith("InvalidLock");
      await expect(bond.write.fundBond([now + 366n * DAY], { value: 1n })).to.be.rejectedWith("InvalidLock");
      await bond.write.fundBond([now + 300n * DAY], { value: 1n });
    });

    it("payBatch with a huge maxCount finishes a half-done payout", async () => {
      const { bond, publicClient } = await loadFixture(downFixture);
      await bond.write.payBatch([1n, 1n]);
      await bond.write.payBatch([1n, 2n ** 256n - 1n]);
      expect((await bond.read.getOutage([1n])).nextIndex).to.equal(3);
      for (const c of makeCustomers(3)) {
        expect(await publicClient.getBalance({ address: c })).to.equal(PAYOUT);
      }
    });

    it("needs exactly three different, non-zero watchers and a server", async () => {
      const [, server, w1, w2, w3] = await hre.viem.getWalletClients();
      const s = server.account.address;
      const [a, b, c] = [w1.account.address, w2.account.address, w3.account.address];
      const deploy = (srv: Address, ws: Address[]) => hre.viem.deployContract("UptimeBond", [srv, ws, PAYOUT, SLASH]);
      await expect(deploy(s, [a, b])).to.be.rejectedWith("InvalidConfig");
      await expect(deploy(s, [a, b, c, s])).to.be.rejectedWith("InvalidConfig");
      await expect(deploy(s, [a, a, b])).to.be.rejectedWith("InvalidConfig");
      await expect(deploy(s, [a, zeroAddress, b])).to.be.rejectedWith("InvalidConfig");
      await expect(deploy(zeroAddress, [a, b, c])).to.be.rejectedWith("InvalidConfig");
      await deploy(s, [a, b, c]);
    });
  });

  describe("slashing", () => {
    it("rejects a bad setup", async () => {
      const [, server, w1] = await hre.viem.getWalletClients();
      await expect(
        hre.viem.deployContract("UptimeBond", [server.account.address, [w1.account.address], PAYOUT, 0n]),
      ).to.be.rejectedWith("InvalidConfig");
      await expect(
        hre.viem.deployContract("UptimeBond", [
          server.account.address,
          [w1.account.address, w1.account.address],
          PAYOUT,
          SLASH,
        ]),
      ).to.be.rejectedWith("InvalidConfig");
    });

    it("a watcher registers with enough stake for five slashes", async () => {
      const { bond } = await loadFixture(deployFixture);
      expect(await bond.read.minWatcherStake()).to.equal(SLASH * 5n);
    });

    it("cuts the watcher who said 'up' when the decision is 'down'; the cut pays customers first", async () => {
      const { bond, w3, asW1, asW2, asW3 } = await loadFixture(readyFixture);
      await asW1.write.vote([1n, true]);
      await asW3.write.vote([1n, false]); // the faulty watcher
      await asW2.write.vote([1n, true]);

      expect(await bond.read.watcherStake([w3.account.address])).to.equal(MIN_STAKE - SLASH);
      const [slashed] = await bond.getEvents.WatcherSlashed();
      expect(slashed.args.watcher).to.equal(getAddress(w3.account.address));
      expect(slashed.args.amount).to.equal(SLASH);
      // 3 × PAYOUT came out of the pool, the company bond was not touched.
      expect(await bond.read.customerPool()).to.equal(SLASH - PAYOUT * 3n);
      expect(await bond.read.bond()).to.equal(parseEther("5"));
      expect(await bond.read.reserved()).to.equal(PAYOUT * 3n);
    });

    it("cuts the watcher who said 'down' when the decision is 'up'", async () => {
      const { bond, w1, w2, w3, asW1, asW2, asW3 } = await loadFixture(readyFixture);
      await asW1.write.vote([1n, true]);
      await asW2.write.vote([1n, false]);
      await asW3.write.vote([1n, false]);
      expect(await bond.read.watcherStake([w1.account.address])).to.equal(MIN_STAKE - SLASH);
      expect(await bond.read.watcherStake([w2.account.address])).to.equal(MIN_STAKE);
      expect(await bond.read.watcherStake([w3.account.address])).to.equal(MIN_STAKE);
      expect(await bond.read.customerPool()).to.equal(SLASH);
    });

    it("does not cut watchers who did not vote, nor anyone when the outage expires", async () => {
      const { bond, w1, w2, w3, asW1, asW2, asStranger } = await loadFixture(readyFixture);
      await asW1.write.vote([1n, true]);
      await asW2.write.vote([1n, true]);
      expect(await bond.read.watcherStake([w3.account.address])).to.equal(MIN_STAKE);

      await asW1.write.confirmRecovery([1n]);
      await asW2.write.confirmRecovery([1n]);
      await asW1.write.vote([2n, true]);
      await time.increase(60);
      await asStranger.write.closeExpired([2n]);
      for (const w of [w1, w2, w3]) {
        expect(await bond.read.watcherStake([w.account.address])).to.equal(MIN_STAKE);
      }
      expect(await bond.read.customerPool()).to.equal(0n);
    });

    it("rejects a vote after the decision without cutting it", async () => {
      const { bond, w3, asW3 } = await loadFixture(downFixture);
      await expect(asW3.write.vote([1n, false])).to.be.rejectedWith("VotingClosed");
      expect(await bond.read.watcherStake([w3.account.address])).to.equal(MIN_STAKE);
    });

    it("a watcher without enough stake for one more cut cannot vote", async () => {
      const { bond, w3, asW1, asW2, asW3 } = await loadFixture(readyFixture);
      for (let id = 1n; id <= 5n; id++) {
        await asW1.write.vote([id, true]);
        await asW3.write.vote([id, false]);
        await asW2.write.vote([id, true]);
        await asW1.write.confirmRecovery([id]);
        await asW2.write.confirmRecovery([id]);
      }
      expect(await bond.read.watcherStake([w3.account.address])).to.equal(0n);
      await asW1.write.vote([6n, true]);
      await expect(asW3.write.vote([6n, false])).to.be.rejectedWith("NotEnoughStake");
      await expect(asW3.write.confirmRecovery([5n])).to.be.rejectedWith("NotEnoughStake");
      // Topping up the stake lets it vote again.
      await asW3.write.registerWatcher({ value: MIN_STAKE });
      await asW3.write.vote([6n, true]);
    });

    it("the company cannot withdraw the customer pool", async () => {
      const { bond, publicClient, asW1, asW2, asW3, lock } = await loadFixture(readyFixture);
      await asW1.write.vote([1n, true]);
      await asW2.write.vote([1n, false]);
      await asW3.write.vote([1n, false]); // w1 cut, nothing to pay
      await time.increaseTo(lock);
      await bond.write.withdrawBond();
      expect(await bond.read.bond()).to.equal(0n);
      expect(await bond.read.customerPool()).to.equal(SLASH);
      const held = await publicClient.getBalance({ address: bond.address });
      expect(held >= SLASH).to.equal(true);
    });
  });

  describe("gas", () => {
    it("measures payBatch for 100 customers", async () => {
      const f = await loadFixture(deployFixture);
      await f.bond.write.fundBond([BigInt(await time.latest()) + DAY], { value: parseEther("5") });
      await f.asServer.write.registerBatch([makeCustomers(100)]);
      await f.asW1.write.vote([1n, true]);
      await f.asW2.write.vote([1n, true]);
      const hash = await f.bond.write.payBatch([1n, 100n]);
      const receipt = await f.publicClient.waitForTransactionReceipt({ hash });
      console.log(`      payBatch(100 new addresses) gasUsed: ${receipt.gasUsed}`);
      expect(await f.bond.getEvents.Paid({}, { fromBlock: receipt.blockNumber })).to.have.length(100);
    });
  });
});
