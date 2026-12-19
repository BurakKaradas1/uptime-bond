import { expect } from "chai";
import hre from "hardhat";
import { zeroAddress, zeroHash } from "viem";

const HASH = `0x${"ab".repeat(32)}` as const;
const OTHER = `0x${"cd".repeat(32)}` as const;
const BOND = "0x00000000000000000000000000000000000b0bd0" as const;

async function deploy() {
  const [deployer, recorder, stranger] = await hre.viem.getWalletClients();
  const log = await hre.viem.deployContract("WitnessLog", [recorder.account.address, BOND]);
  const as = (wallet: typeof deployer) => hre.viem.getContractAt("WitnessLog", log.address, { client: { wallet } });
  return { log, asRecorder: await as(recorder), asStranger: await as(stranger), deployer };
}

describe("WitnessLog", () => {
  it("records the totals and the evidence hash of an outage once", async () => {
    const { log, asRecorder } = await deploy();
    await asRecorder.write.record([1n, 40, 37, HASH]);
    const r = await log.read.resultOf([1n]);
    expect(r.total).to.equal(40);
    expect(r.failed).to.equal(37);
    expect(r.evidenceHash).to.equal(HASH);
    expect(r.recordedAt > 0n).to.equal(true);
    await expect(asRecorder.write.record([1n, 41, 37, OTHER])).to.be.rejectedWith("AlreadyRecorded");
    expect((await log.read.resultOf([1n])).evidenceHash).to.equal(HASH);
  });

  it("emits WitnessRecorded", async () => {
    const { log, asRecorder } = await deploy();
    await asRecorder.write.record([2n, 12, 0, HASH]);
    const events = await log.getEvents.WitnessRecorded();
    expect(events).to.have.length(1);
    expect(events[0].args).to.deep.include({ outageId: 2n, total: 12, failed: 0, evidenceHash: HASH });
  });

  it("only the recorder may write", async () => {
    const { asStranger } = await deploy();
    await expect(asStranger.write.record([1n, 1, 1, HASH])).to.be.rejectedWith("NotRecorder");
  });

  it("refuses an empty hash and more failures than results", async () => {
    const { asRecorder } = await deploy();
    await expect(asRecorder.write.record([1n, 1, 0, zeroHash])).to.be.rejectedWith("EmptyHash");
    await expect(asRecorder.write.record([1n, 3, 4, HASH])).to.be.rejectedWith("FailedAboveTotal");
  });

  it("an outage with no result reads as empty", async () => {
    const { log } = await deploy();
    const r = await log.read.resultOf([9n]);
    expect([r.total, r.failed, r.evidenceHash, r.recordedAt]).to.deep.equal([0, 0, zeroHash, 0n]);
  });

  it("the deployer records when no recorder is given", async () => {
    const { deployer } = await deploy();
    const log = await hre.viem.deployContract("WitnessLog", [zeroAddress, BOND]);
    expect((await log.read.recorder()).toLowerCase()).to.equal(deployer.account.address.toLowerCase());
  });

  it("belongs to one UptimeBond, which must be given", async () => {
    const { log } = await deploy();
    expect((await log.read.uptimeBond()).toLowerCase()).to.equal(BOND.toLowerCase());
    await expect(hre.viem.deployContract("WitnessLog", [zeroAddress, zeroAddress])).to.be.rejectedWith("NoUptimeBond");
  });
});
