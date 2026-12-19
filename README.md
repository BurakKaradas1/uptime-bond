# uptime-bond (Kesinti Kefili)

A company locks a bond. When its service goes down and independent watchers confirm it, customers are paid from that bond automatically. Built on Monad testnet at Monad Blitz Kayseri v2, 19 December 2026.

## Status

- [x] Phone registration page and server
- [ ] Bond contract
- [ ] Order service and watchers
- [ ] Stage screen

## Working together

Team rules are in [CONTRIBUTING.md](CONTRIBUTING.md), the shared technical agreement is in [SPEC.md](SPEC.md) (Turkish).

## Folders

- `contracts/` Solidity contract and its shared interface
- `screens/phone/` phone page source, built into `docs/` for GitHub Pages
- `services/` registration server
- `docs/config.json` current server address, read by the phone page

## Run

```sh
npm install
npm test
npm run build:phone
npm run server
```

Node.js 22 or newer. Registrations are stored in `data/`, which is not in Git.

## What is real and what is sample data

- Cafe names are sample names given by the system.
- MON on testnet has no real value.
- The phone keeps a temporary wallet key in its own browser. The server never receives it.
