import { expect } from "chai";
import hre from "hardhat";
import { sha256, toHex, zeroAddress } from "viem";

const REHEARSAL = "0x00000000000000000000000000000000000000a1";
const STAGE = "0x00000000000000000000000000000000000000a2";

describe("ReportLog", () => {
  async function deploy() {
    const [publisher, stranger] = await hre.viem.getWalletClients();
    const log = await hre.viem.deployContract("ReportLog", [publisher.account.address]);
    const asStranger = await hre.viem.getContractAt("ReportLog", log.address, { client: { wallet: stranger } });
    return { log, asStranger, publisher };
  }

  it("stores the fingerprint of each part once", async () => {
    const { log } = await deploy();
    const h1 = sha256(toHex('{"part":1}'));
    const h2 = sha256(toHex('{"part":2}'));
    await log.write.publish([STAGE, 7n, 1, h1]);
    await log.write.publish([STAGE, 7n, 2, h2]);
    expect(await log.read.reportHash([STAGE, 7n, 1])).to.equal(h1);
    expect(await log.read.reportHash([STAGE, 7n, 2])).to.equal(h2);
    const events = await log.getEvents.ReportPublished({}, { fromBlock: 0n });
    expect(events.map((e) => e.args.part)).to.deep.equal([1, 2]);
  });

  it("cannot write the same part of the same outage twice", async () => {
    const { log } = await deploy();
    await log.write.publish([STAGE, 1n, 1, sha256(toHex("a"))]);
    await expect(log.write.publish([STAGE, 1n, 1, sha256(toHex("b"))])).to.be.rejectedWith("AlreadyPublished");
    await log.write.publish([STAGE, 2n, 1, sha256(toHex("b"))]); // another outage is fine
  });

  it("rehearsal and stage outage 1 do not collide", async () => {
    const { log } = await deploy();
    await log.write.publish([REHEARSAL, 1n, 1, sha256(toHex("rehearsal"))]);
    await log.write.publish([STAGE, 1n, 1, sha256(toHex("stage"))]);
    expect(await log.read.reportHash([STAGE, 1n, 1])).to.equal(sha256(toHex("stage")));
  });

  it("only the publisher writes", async () => {
    const { asStranger } = await deploy();
    await expect(asStranger.write.publish([STAGE, 1n, 1, sha256(toHex("a"))])).to.be.rejectedWith("NotPublisher");
  });

  it("rejects a wrong part number and an empty hash", async () => {
    const { log } = await deploy();
    await expect(log.write.publish([STAGE, 1n, 0, sha256(toHex("a"))])).to.be.rejectedWith("InvalidPart");
    await expect(log.write.publish([STAGE, 1n, 3, sha256(toHex("a"))])).to.be.rejectedWith("InvalidPart");
    await expect(log.write.publish([STAGE, 1n, 1, `0x${"0".repeat(64)}`])).to.be.rejectedWith("EmptyHash");
  });

  it("the deployer publishes when no publisher is given", async () => {
    const [deployer] = await hre.viem.getWalletClients();
    const log = await hre.viem.deployContract("ReportLog", [zeroAddress]);
    expect((await log.read.publisher()).toLowerCase()).to.equal(deployer.account.address.toLowerCase());
  });
});
