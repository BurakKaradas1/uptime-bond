# uptime-bond (Kesinti Kefili)

**If a service goes down, the company does not apologise: its locked bond pays the customers automatically.**

A company locks a bond in a contract. Three watchers keep placing test orders on the company's order system. When two of them say "down", the decision is made on chain and the customers who were registered on chain before the outage opened are paid from that bond. If the bond and customer pool are not enough, each payment shrinks; if they are empty, nothing is paid. The company cannot withdraw the bond while it is locked, while a vote is open or while a payment is pending, and it cannot stop a payment by saying "it worked for us".

Built on Monad testnet at Monad Blitz Kayseri v2, 19 December 2026.

## Status

Every part of the demo is in `main` and has run end to end on testnet: registration, orders, a real shutdown, votes, the decision and the payouts.

| Part | State |
|---|---|
| Contract: bond, registration, votes, payouts, penalty | Done and tested (#1, #6). Deployed on testnet for `rehearsal` and `stage` (#5) |
| Phone page | Done (#9). Live on GitHub Pages, reads the server and order system addresses from `docs/config.json` |
| Projector screen | Done (#8). Served by the registration server at `/stage/` with live data |
| Order system and remote control | Done (#2) |
| Watcher program | Done (#3) |
| Server: writing registrations on chain and running payouts | Done (#26). Issue #4 is still open |
| Server: live state (`GET /state`) | Done (#7) |
| Outage report | Done (#10). Fingerprints go to `ReportLog` |
| Hall witness | Done (#11, #31). Fingerprints go to `WitnessLog` |
| Rehearsal and video | In progress (#12, #13) |

## Demo

- **Video:** not uploaded yet (#13)
- **Contract (`stage`):** [`0x26C464ddb1E4651F8b124dE4Fb17746590690fe5`](https://testnet.monadvision.com/address/0x26C464ddb1E4651F8b124dE4Fb17746590690fe5)
- **Contract (`rehearsal`):** [`0x96AE312b046A605873a88c2e0eA1A3aEC8f38B25`](https://testnet.monadvision.com/address/0x96AE312b046A605873a88c2e0eA1A3aEC8f38B25)
- **Phone page:** https://burakkaradas1.github.io/uptime-bond/

All addresses, including each contract's `WitnessLog`, are in `deployments.json`. The `ReportLog` address is in `screens/report/config.json`.

In the demo, people in the hall scan a QR code and get a cafe. They place orders from their phones and the orders show on the projector. Then the order system is really shut down, the watchers vote, and the payments arrive on the phones while the cafe names scroll on the projector.

## How it works

1. **Bond:** the company calls `fundBond`. The lock can only be extended. The bond cannot be withdrawn while it is locked, while a vote is open or while a payment is pending.
2. **Customers:** a phone creates a temporary wallet in its browser and signs a registration message. The server writes the address on chain with `registerBatch` (150 customers at most).
3. **Watchers:** three watchers, set when the contract is deployed, each place a test order about once a second. After two failed checks in a row they vote. Before voting, each watcher checks its own internet connection.
4. **Decision:** the second vote in the same direction decides. A "down" decision reserves the payout (customer pool first, then the bond). If two watchers say "up", or no decision comes within 60 seconds, the outage closes without payment.
5. **Payout:** `payBatch` pays the customers who were registered before the outage, in groups. A failed payment does not stop the others; its amount goes to the customer pool. If the server stops, `services/pay.mjs` finishes the payouts from another computer; nobody is paid twice.
6. **Penalty:** a watcher who voted against the decision loses part of its stake, which goes to the customer pool. The company cannot withdraw the pool.
7. **Recovery:** after a "down" decision, a new outage can only open after two watchers confirm the service has recovered.

Two records are kept as evidence only; they never change a decision or a payment:

- **Outage report:** from 5 minutes before the outage until 5 minutes after the last payment. Part 1 is written when the payout ends, part 2 five minutes later. The file is served at `/reports/<env>/`, its SHA-256 goes on chain in `ReportLog`. The report page is at `/report/`.
- **Hall witness:** when an outage opens, phones in the hall try one order each and sign the result. The server keeps one result per registered phone and records the SHA-256 of the evidence file in `WitnessLog`. `WITNESS=off` turns it off.

## What is real and what is sample data

| Data | Real or sample | Source |
|---|---|---|
| Bond, votes, decisions, payments | Real | Monad testnet |
| Registered and paid customer counts | Real | Contract |
| Orders | Real attempts | Sent from phones to the running order system; no coffee is delivered |
| The outage | Real | The order system process is actually stopped by the remote control |
| Detection time | Real when measured | From the remote control's stop to the decision on chain. Shown as "—" if the stop was not recorded |
| Payout time | Real | From the decision to the last payment, taken from on-chain blocks |
| Menu, items and prices | Sample | Prepared by the team, labelled "örnek" on screen |
| Cafe names | Sample | Given by the system |
| The company | Played by the team | |
| Money | Test MON | Has no real value |

If a value that should be real does not arrive, the screens show "veri yok" or "—" instead of a made-up number. `?demo=<name>` on the projector shows sample data and says so on screen.

Rehearsal and stage registrations share `data/registrations.json` unless `DATA_FILE` is set. When the server starts on a different contract, every customer it already knows is written on chain again, so rehearsal phones take places on the stage contract. A phone keeps its wallet key in the browser and registers again by itself, without a button press, when the server does not know it. Before the stage, use a fresh `DATA_FILE` and have every rehearsal phone close the page and clear the site's data.

## Known limits

- **We run all three watchers.** In a real product they would be run by independent parties. If two watchers are fooled or collude, the system pays wrongly. One outage costs at most one payment per registered customer, but two colluding watchers can confirm recovery and open a new outage straight away. The contract has no waiting time or outage limit, so they can repeat this until the whole bond is paid out.
- **After the lock ends, the bond can be withdrawn during a real outage** if no watcher has voted yet: `withdrawBond` only checks the lock, an open vote and pending payments.
- **Our server registers the customers,** so it could add fake customers. Each phone proves it holds its key, but the list itself is ours.
- **One company, one service, test money only.** No real money, no membership, no mobile app.
- **A watcher's exit date is fixed when it registers.** If the company later extends its lock, a watcher can leave before the bond unlocks.
- **The phone shows only its last payment.** During an unfinished outage it shows only a payment from that outage; there is no payment history.
- **The tunnel addresses change.** The phone page reaches the server and the order system through temporary tunnels written in `docs/config.json`. When a tunnel restarts, the file has to be updated and pushed.
- We have not asked a lawyer whether this counts as insurance or a guarantee.

## Folders

- `contracts/` Solidity contracts (`UptimeBond.sol`, `ReportLog.sol`, `WitnessLog.sol`), the shared interface (`IUptimeBond.sol`), tests and deploy scripts
- `services/` registration server (`server.mjs`), order system (`orders.mjs`), remote control (`control.mjs`), watcher (`watcher.mjs`), backup payer (`pay.mjs`), outage report (`report.mjs`) and hall witness (`witness.mjs`)
- `screens/phone/` phone page source, built into `docs/` for GitHub Pages
- `screens/stage/` projector screen, served at `/stage/`
- `screens/report/` outage report page, served at `/report/`
- `docs/config.json` server and order system addresses read by the phone page
- `deployments.json` contract addresses for `rehearsal` and `stage`

## Run

```sh
npm install
npm test
npm run build:phone
```

Node.js 22 or newer. Programs read `.env` in the repository root. Secrets (`PRIVATE_KEY`, `RPC_URL`, `CONTROL_TOKEN`) live only in `.env` files, which are not in Git. `BOND_ENV=rehearsal` or `BOND_ENV=stage` is required; there is no default.

| Program | Command | Port |
|---|---|---|
| Registration server and projector | `npm run server` | 8787, projector at `/stage/` |
| Remote control, which starts the order system | `node services/control.mjs` | 8789, order system on 8788 |
| Watcher, three copies on three networks | `node services/watcher.mjs` | none |
| Backup payer | `node services/pay.mjs` | none |

The watcher also needs `ORDERS_URL` and `SERVER_URL`, and each copy uses its own watcher wallet. Registrations and logs are stored in `data/`, which is not in Git.

Deploying and funding the contracts is done from `contracts/`; the order and the variables are in `contracts/.env.example`.

The projector can be checked with sample data: open `/stage/?demo=paying`. Other states: `up`, `outage`, `voting`, `paid`, `recovered`, `rejected`, `partial`, `nofunds`, `second`, `nodata`, `offline`.

## Working together

Team rules are in [CONTRIBUTING.md](CONTRIBUTING.md), the shared technical agreement is in [SPEC.md](SPEC.md) (Turkish).
