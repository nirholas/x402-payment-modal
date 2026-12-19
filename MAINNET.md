# Going live on mainnet

This package is a buyer-side modal plus a Solana transaction builder. It holds
no keys and settles nothing, so "going live" means: publish a release that
speaks x402 v2, and run a seller (for example `examples/server-express`) with a
real payee and a mainnet facilitator. Nothing below has been done; each step
needs the owner.

## 1. Release the client (owner)

npm `@three-ws/x402-payment-modal@1.2.1` still sends v1 `X-PAYMENT` and cannot
pay an x402 v2 seller. Publish this source (CHANGELOG "2.0.0 (unreleased)";
bump `version` in package.json and `VERSION` in src/index.js together) with
`npm publish`. Until then, serve `src/` yourself as the examples do.

## 2. Run a seller

`examples/server-express/server.js` (EVM and/or Solana) or
`examples/solana-crypto-paywall/server.mjs` (Solana only).

| Variable | Mainnet value | Notes |
| --- | --- | --- |
| `PAY_TO_EVM` | your 0x address | Receives USDC. No default; the server refuses to start without a payee. Never an anvil default account. |
| `EVM_NETWORK` | `eip155:8453` (Base) | Default is Base Sepolia; mainnet must be set on purpose. |
| `PAY_TO_SOLANA` | your base58 address | Must already have a USDC token account (create it once, about 0.002 SOL rent); prepare refuses otherwise. |
| `SOLANA_NETWORK` | `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` (server-express) or `mainnet` (paywall) | Default is devnet. |
| `FACILITATOR_URL` / `X402_FACILITATOR_URL` | a mainnet facilitator, e.g. `https://facilitator.payai.network` or CDP | The default `https://x402.org/facilitator` settles testnets only. The facilitator pays gas/fees; the seller funds nothing. |
| `SOLANA_RPC_URL` | a dedicated mainnet RPC | Used only to build the transaction (reads the mint, the payee's token account, a blockhash). |
| `PRICE` | e.g. `$0.01` | Server-side only; never read from the request. |

Hosting: any Node 22.20+ host. The seller must send
`Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE` and allow
`payment-signature` for cross-origin pages (both examples do).

Wallets to fund: none on the seller side. The buyer needs USDC (about $0.01 per
test call) on Base or Solana; no ETH or SOL (the facilitator sponsors fees).

## 3. First real payment test

```bash
PAY_TO_EVM=0xYourPayee EVM_NETWORK=eip155:8453 \
FACILITATOR_URL=https://facilitator.payai.network \
node examples/server-express/server.js
# open http://localhost:3000, pay $0.01 with a browser wallet on Base
```

Then confirm on basescan that the USDC `Transfer` to `PAY_TO_EVM` landed, and
record the transaction hash here.

| Date | Network | Tx | Notes |
| --- | --- | --- | --- |
| (none yet) | | | |
