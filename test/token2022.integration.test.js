// Opt-in integration test: confirms prepareSolanaCheckout builds a valid
// transaction for BOTH a legacy SPL Token mint (USDC) and a Token-2022 mint
// (THREE). It needs a live Solana mainnet RPC, so it is skipped unless
// X402_INTEGRATION is set — the default `npm test` stays fully offline.
//
//   X402_INTEGRATION=1 X402_TEST_PAYTO=<address with USDC + THREE token accounts> npm test
//   (add SOLANA_RPC_URL=https://your-rpc for a dedicated RPC)
//
// prepare refuses a payTo without a token account for the mint (the fee payer
// may not create it, scheme_exact_svm §2.1.1), so the payee must be real.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareSolanaCheckout, solanaAccept } from '../server/checkout.js';

const RPC = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const PAY_TO = process.env.X402_TEST_PAYTO;
const run = process.env.X402_INTEGRATION && PAY_TO ? test : test.skip;

// Buyer and fee payer only need to be distinct valid addresses: prepare reads
// the mint, the payee's token account and a blockhash, never the buyer's balance.
const BUYER = '11111111111111111111111111111112';
const FEE_PAYER = 'SysvarRent111111111111111111111111111111111';

run('prepareSolanaCheckout builds a tx for legacy USDC', async () => {
	const accept = solanaAccept({ token: 'usdc', uiAmount: '0.001', payTo: PAY_TO, feePayer: FEE_PAYER });
	const prepared = await prepareSolanaCheckout({ accept, buyer: BUYER, rpcUrl: RPC });
	assert.equal(prepared.network, accept.network);
	assert.ok(Buffer.from(prepared.tx_base64, 'base64').length > 100);
});

run('prepareSolanaCheckout builds a tx for Token-2022 THREE', async () => {
	// THREE (FeMbDoX…pump) is owned by the Token-2022 program. Before the
	// program-detection fix this threw TokenInvalidAccountOwnerError.
	const accept = solanaAccept({ token: 'three', uiAmount: '1', payTo: PAY_TO, feePayer: FEE_PAYER });
	const prepared = await prepareSolanaCheckout({ accept, buyer: BUYER, rpcUrl: RPC });
	assert.equal(prepared.network, accept.network);
	assert.ok(Buffer.from(prepared.tx_base64, 'base64').length > 100);
});
