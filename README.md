# uptime-bond (Kesinti Kefili)

**If a service goes down, the company does not apologise: its locked bond pays the customers automatically.**

A company locks a bond in a contract. Three watchers keep placing test orders on the company's order system. When two of them say "down", the decision is made on chain and the customers who were registered on chain before the outage opened are paid from that bond. If the bond and customer pool are not enough, each payment shrinks; if they are empty, nothing is paid. The company cannot withdraw the bond while it is locked, while a vote is open or while a payment is pending, and it cannot stop a payment by saying "it worked for us".

Built on Monad testnet at Monad Blitz Kayseri v2, 19 December 2026.

## Status

Work in progress. This README describes the planned demo; parts of it are not in `main` yet.

| Part | State |
|---|---|
| Contract: bond, registration, votes, payouts, penalty | Done and tested (#1, #6). Not deployed to testnet yet (#5) |
| Phone page | Code done (#9). Ordering does not work on the live page yet: `docs/config.json` has no `orders` address |
| Projector screen | Done (#8). Checked with sample data only |
| Order system and remote control | Done (#2) |
| Watcher program | In progress (#3) |
| Server: writing registrations on chain and running payouts | In progress (#4) |
| Server: live state (`GET /state`) and serving the projector at `/stage/` | In progress (#7) |
| Outage report, hall witness | In progress (#10, #11) |

Until #3, #4, #5 and #7 are merged, no vote, decision or payment has happened on testnet, and the projector cannot show live data. Until the order system's address is added to `docs/config.json`, the phone page shows "Menü şu an yüklenemedi" and no order can be placed from a phone.

## Demo

- **Video (90 s):** not uploaded yet
- **Contract (`stage`):** not deployed yet. The address and explorer link go here once `deployments.json` has the `stage` entry.
- **Phone page:** https://burakkaradas1.github.io/uptime-bond/

In the demo, people in the hall scan a QR code and get a cafe. They place orders from their phones and the orders show on the projector. Then the order system is really shut down, the watchers vote, and the payments arrive on the phones while the cafe names scroll on the projector.

## How it works

1. **Bond:** the company calls `fundBond`. The lock can only be extended. The bond cannot be withdrawn while it is locked, while a vote is open or while a payment is pending.
2. **Customers:** a phone creates a temporary wallet in its browser and signs a registration message. The server writes the address on chain with `registerBatch` (150 customers at most).
3. **Watchers:** three watchers, set when the contract is deployed, each place a test order about once a second. After two failed checks in a row they vote. Before voting, each watcher checks its own internet connection.
4. **Decision:** the second vote in the same direction decides. A "down" decision reserves the payout (customer pool first, then the bond). If two watchers say "up", or no decision comes within 60 seconds, the outage closes without payment.
5. **Payout:** `payBatch` pays the customers who were registered before the outage, in groups. A failed payment does not stop the others; its amount goes to the customer pool.
6. **Penalty:** a watcher who voted against the decision loses part of its stake, which goes to the customer pool. The company cannot withdraw the pool.
7. **Recovery:** after a "down" decision, a new outage can only open after two watchers confirm the service has recovered.

## What is real and what is sample data

This is the plan for the demo. The rows marked real become real once the parts in [Status](#status) are merged and the contract is deployed.

| Data | Real or sample | Source |
|---|---|---|
| Bond, votes, decisions, payments | Real | Monad testnet |
| Registered and paid customer counts | Real | Contract |
| Orders | Real attempts | Sent from phones to the running order system; no coffee is delivered |
| The outage | Real | The order system process is actually stopped |
| Detection and payout times | Real | Measured at that moment; payout time is taken from on-chain payments |
| Menu, items and prices | Sample | Prepared by the team, labelled "örnek" on screen |
| Cafe names | Sample | Given by the system |
| The company | Played by the team | |
| Money | Test MON | Has no real value |

If a value that should be real does not arrive, the screens show "veri yok" instead of a made-up number.

Rehearsal and stage registrations are not separated in code yet: the server always uses `data/registrations.json` unless `DATA_FILE` is set. A separate `DATA_FILE` for the stage is not enough on its own: a rehearsal phone keeps its wallet key in the browser, and when the server does not know it, the phone page registers again by itself, without a button press. Each such phone takes one of the 150 places. Before the stage, every rehearsal phone must close the page and clear the site's data.

## Known limits

- **We run all three watchers.** In a real product they would be run by independent parties. If two watchers are fooled or collude, the system pays wrongly. One outage costs at most one payment per registered customer, but two colluding watchers can confirm recovery and open a new outage straight away. The contract has no waiting time or outage limit, so they can repeat this until the whole bond is paid out.
- **After the lock ends, the bond can be withdrawn during a real outage** if no watcher has voted yet: `withdrawBond` only checks the lock, an open vote and pending payments.
- **Our server registers the customers,** so it could add fake customers. Each phone proves it holds its key, but the list itself is ours.
- **One company, one service, test money only.** No real money, no membership, no mobile app.
- **A watcher's exit date is fixed when it registers.** If the company later extends its lock, a watcher can leave before the bond unlocks.
- **The phone does not know which outage a payment belongs to.** With more than one outage, an older payment can be shown as the current one.
- We have not asked a lawyer whether this counts as insurance or a guarantee.

## Folders

- `contracts/` Solidity contract (`UptimeBond.sol`), its shared interface (`IUptimeBond.sol`) and tests
- `services/` registration server, order system (`orders.mjs`) and its remote control (`control.mjs`)
- `screens/phone/` phone page source, built into `docs/` for GitHub Pages
- `screens/stage/` projector screen. It will be served by the registration server at `/stage/` once #7 is merged; today `npm run server` returns 404 there
- `docs/config.json` server addresses read by the phone page. Today it has only the registration server (`api`); the order system's address (`orders`) is not there yet

## Run

```sh
npm install
npm test
npm run build:phone
npm run server
```

Node.js 22 or newer. Registrations are stored in `data/`, which is not in Git. Secrets (`PRIVATE_KEY`, `RPC_URL`, `CONTROL_TOKEN`) live only in `.env` files, which are not in Git either.

Until #7 is merged, the projector screen can only be checked with sample data: serve the `screens/stage/` folder with any static server and open `index.html?demo=paying`. Other states: `up`, `outage`, `voting`, `paid`, `recovered`, `rejected`, `partial`, `nofunds`, `second`, `nodata`, `offline`.

## Working together

Team rules are in [CONTRIBUTING.md](CONTRIBUTING.md), the shared technical agreement is in [SPEC.md](SPEC.md) (Turkish).
