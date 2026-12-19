# uptime-bond (Kesinti Kefili)

**If a service goes down, the company does not apologise: its locked bond pays the customers automatically.**

A company locks a bond in a contract. Three watchers keep placing test orders on the company's order system. When two of them say "down", the decision is made on chain and every registered customer is paid from that bond. The company cannot withdraw the bond during an outage and cannot stop the payment by saying "it worked for us".

Built on Monad testnet at Monad Blitz Kayseri v2, 19 December 2026.

## Demo

- **Video (90 s):** not uploaded yet
- **Contract (`stage`):** not deployed yet. The address and explorer link go here once `deployments.json` has the `stage` entry.
- **Phone page:** https://burakkaradas1.github.io/uptime-bond/

In the demo, people in the hall scan a QR code and get a cafe. They place orders from their phones and the orders show on the projector. Then the order system is really shut down, the watchers vote, and the payments arrive on the phones while the cafe names scroll on the projector.

## How it works

1. **Bond:** the company calls `fundBond`. The lock can only be extended. The bond cannot be withdrawn while an outage is open or a payment is pending.
2. **Customers:** a phone creates a temporary wallet in its browser and signs a registration message. The server writes the address on chain with `registerBatch` (150 customers at most).
3. **Watchers:** three watchers, set when the contract is deployed, each place a test order about once a second. After two failed checks in a row they vote. Before voting, each watcher checks its own internet connection.
4. **Decision:** the second vote in the same direction decides. A "down" decision reserves the payout (customer pool first, then the bond). If two watchers say "up", or no decision comes within 60 seconds, the outage closes without payment.
5. **Payout:** `payBatch` pays the customers who were registered before the outage, in groups. A failed payment does not stop the others; its amount goes to the customer pool.
6. **Penalty:** a watcher who voted against the decision loses part of its stake, which goes to the customer pool. The company cannot withdraw the pool.
7. **Recovery:** after a "down" decision, a new outage can only open after two watchers confirm the service has recovered.

## What is real and what is sample data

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

If a value that should be real does not arrive, the screens show "veri yok" instead of a made-up number. Records produced in rehearsals are not shown as real audience members.

## Known limits

- **We run all three watchers.** In a real product they would be run by independent parties. If two watchers are fooled or collude, the system pays wrongly. The loss is limited to one fixed payment per registered customer per outage.
- **Our server registers the customers,** so it could add fake customers. Each phone proves it holds its key, but the list itself is ours.
- **One company, one service, test money only.** No real money, no membership, no mobile app.
- **A watcher's exit date is fixed when it registers.** If the company later extends its lock, a watcher can leave before the bond unlocks.
- **The phone does not know which outage a payment belongs to.** With more than one outage, an older payment can be shown as the current one.
- We have not asked a lawyer whether this counts as insurance or a guarantee.

## Folders

- `contracts/` Solidity contract (`UptimeBond.sol`), its shared interface (`IUptimeBond.sol`) and tests
- `services/` registration server, order system (`orders.mjs`) and its remote control (`control.mjs`)
- `screens/phone/` phone page source, built into `docs/` for GitHub Pages
- `screens/stage/` projector screen, served by the registration server at `/stage/`
- `docs/config.json` current server addresses, read by the phone page

## Run

```sh
npm install
npm test
npm run build:phone
npm run server
```

Node.js 22 or newer. Registrations are stored in `data/`, which is not in Git. Secrets (`PRIVATE_KEY`, `RPC_URL`, `CONTROL_TOKEN`) live only in `.env` files, which are not in Git either.

The projector screen can be checked without a server: open `screens/stage/index.html?demo=paying` from any static server. Other states: `up`, `outage`, `voting`, `paid`, `recovered`, `rejected`, `partial`, `nofunds`, `second`, `nodata`, `offline`.

## Working together

Team rules are in [CONTRIBUTING.md](CONTRIBUTING.md), the shared technical agreement is in [SPEC.md](SPEC.md) (Turkish).
