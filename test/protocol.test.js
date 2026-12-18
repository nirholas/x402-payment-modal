// Unit tests for src/protocol.js: what the modal refuses to sign, and the
// x402 v2 wire format it reads and writes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import {
	KNOWN_ASSETS,
	checkAccept,
	parsePaymentRequired,
	buildEvmAuthorization,
	buildPaymentPayload,
	encodeBase64Json,
	decodeBase64Json,
	parseSettlementResponse,
	classifyPaidResponse,
	explorerUrl,
	SOLANA_MAINNET,
	USDC_MINT_SOLANA,
} from '../src/protocol.js';

const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0x1111111111111111111111111111111111111111';
const evmAccept = (over = {}) => ({
	scheme: 'exact',
	network: 'eip155:8453',
	amount: '10000',
	asset: BASE_USDC,
	payTo: PAY_TO,
	maxTimeoutSeconds: 60,
	extra: { name: 'USD Coin', version: '2' },
	...over,
});
const solAccept = (over = {}) => ({
	scheme: 'exact',
	network: SOLANA_MAINNET,
	amount: '10000',
	asset: USDC_MINT_SOLANA,
	payTo: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4',
	maxTimeoutSeconds: 60,
	extra: { feePayer: 'EwWqGE4ZFKLofuestmU4LDdK7XM1N4ALgdZccwYugwGd' },
	...over,
});
const header = (obj) => (name) => (name === 'PAYMENT-REQUIRED' ? encodeBase64Json(obj) : null);

test('the EVM USDC table matches @x402/evm default assets (name, version, decimals)', () => {
	const sdk = new ExactEvmScheme({ address: PAY_TO, signTypedData: async () => '0x' });
	for (const [network, assets] of Object.entries(KNOWN_ASSETS)) {
		if (!network.startsWith('eip155:')) continue;
		for (const [asset, ours] of Object.entries(assets)) {
			const theirs = sdk.findDefaultAsset(asset, network);
			assert.ok(theirs, `${network} ${asset} is an SDK default asset`);
			assert.equal(theirs.name, ours.name, `${network} name`);
			assert.equal(theirs.version, ours.version, `${network} version`);
			assert.equal(theirs.decimals, ours.decimals, `${network} decimals`);
		}
	}
	assert.equal(KNOWN_ASSETS['eip155:8453'][BASE_USDC.toLowerCase()].name, 'USD Coin');
	assert.equal(KNOWN_ASSETS['eip155:84532']['0x036cbd53842c5426634e7929541ec2318f3dcf7e'].name, 'USDC');
});

test('payable entries pass', () => {
	assert.equal(checkAccept(evmAccept()).ok, true);
	assert.equal(checkAccept(solAccept()).ok, true);
});

test('refuses: look-alike asset, wrong network, v1 network names, other schemes', () => {
	assert.match(checkAccept(evmAccept({ asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02914' })).reason, /unknown asset/);
	assert.match(checkAccept(evmAccept({ network: 'eip155:1' })).reason, /unsupported network/);
	assert.match(checkAccept(evmAccept({ network: 'base' })).reason, /unsupported network/);
	assert.match(checkAccept(solAccept({ network: 'solana' })).reason, /unsupported network/);
	// Base USDC on the Base Sepolia network id is a different contract: unknown.
	assert.match(checkAccept(evmAccept({ network: 'eip155:84532' })).reason, /unknown asset/);
	assert.match(checkAccept(evmAccept({ scheme: 'upto' })).reason, /unsupported scheme/);
	assert.match(checkAccept(evmAccept({ extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'permit2' } })).reason, /not supported/);
});

test('refuses an EIP-712 domain that differs from the on-chain one', () => {
	assert.match(checkAccept(evmAccept({ extra: { name: 'USDC', version: '2' } })).reason, /does not match/);
	assert.match(checkAccept(evmAccept({ extra: { name: 'USD Coin', version: '1' } })).reason, /does not match/);
	assert.match(checkAccept(evmAccept({ extra: {} })).reason, /does not match/);
});

test('refuses bad amounts, payees and unbounded timeouts', () => {
	for (const amount of ['0', '-1', '1.5', '', 10000, '01']) assert.equal(checkAccept(evmAccept({ amount })).ok, false, `amount ${amount}`);
	assert.equal(checkAccept(evmAccept({ payTo: '0x0000000000000000000000000000000000000000' })).ok, false);
	assert.equal(checkAccept(evmAccept({ payTo: 'not-an-address' })).ok, false);
	assert.equal(checkAccept(evmAccept({ maxTimeoutSeconds: 86400 })).ok, false);
	assert.equal(checkAccept(evmAccept({ maxTimeoutSeconds: undefined })).ok, false);
	assert.equal(checkAccept(solAccept({ extra: {} })).ok, false, 'Solana needs the facilitator feePayer');
});

test('a host allowlist can add an asset; display data never comes from the seller', () => {
	const token = '0x2222222222222222222222222222222222222222';
	const a = evmAccept({ asset: token, extra: { name: 'Fake', version: '1' } });
	assert.equal(checkAccept(a).ok, false);
	const extraAssets = [{ network: 'eip155:8453', asset: token, symbol: 'TKN', decimals: 18, name: 'Token', version: '1' }];
	assert.equal(checkAccept(a, { extraAssets }).ok, false, 'domain must match the allowlist entry');
	const ok = checkAccept(evmAccept({ asset: token, extra: { name: 'Token', version: '1' } }), { extraAssets });
	assert.equal(ok.ok, true);
	assert.equal(ok.asset.symbol, 'TKN');
});

test('EIP-3009 typed data: known domain, 32-byte nonce, bounded validBefore', () => {
	const now = 1_800_000_000;
	const { typedData, authorization } = buildEvmAuthorization({ accept: evmAccept(), from: PAY_TO.replace(/1/g, '3'), nowSeconds: now });
	assert.deepEqual(typedData.domain, { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: BASE_USDC });
	assert.equal(authorization.validBefore, String(now + 60));
	assert.equal(authorization.validAfter, '0');
	assert.match(authorization.nonce, /^0x[0-9a-f]{64}$/);
	const again = buildEvmAuthorization({ accept: evmAccept(), from: PAY_TO.replace(/1/g, '3'), nowSeconds: now });
	assert.notEqual(again.authorization.nonce, authorization.nonce);
	assert.throws(() => buildEvmAuthorization({ accept: evmAccept({ extra: { name: 'USDC', version: '2' } }), from: PAY_TO }), /refusing to sign/);
});

test('PaymentPayload is v2: accepted echoes the entry, resource echoes the challenge', () => {
	const pr = { x402Version: 2, resource: { url: 'https://s.example/x', description: 'd', mimeType: 'application/json' }, accepts: [evmAccept()] };
	const p = buildPaymentPayload({ paymentRequired: pr, accept: pr.accepts[0], payload: { signature: '0x' } });
	assert.deepEqual(Object.keys(p).sort(), ['accepted', 'payload', 'resource', 'x402Version']);
	assert.equal(p.accepted, pr.accepts[0]);
	assert.equal(p.resource, pr.resource);
});

test('PAYMENT-REQUIRED: header first, v2 body fallback, v1 refused, CORS hint when missing', () => {
	const pr = { x402Version: 2, resource: { url: 'u' }, accepts: [evmAccept()] };
	assert.deepEqual(parsePaymentRequired({ status: 402, getHeader: header(pr), body: {} }), pr);
	assert.deepEqual(parsePaymentRequired({ status: 402, getHeader: () => null, body: pr }), pr);
	assert.throws(
		() => parsePaymentRequired({ status: 402, getHeader: () => null, body: { x402Version: 1, accepts: [{ maxAmountRequired: '1', network: 'base' }] } }),
		(e) => e.code === 'unsupported_x402_version',
	);
	assert.throws(() => parsePaymentRequired({ status: 402, getHeader: () => null, body: { error: 'x' } }), /Access-Control-Expose-Headers: PAYMENT-REQUIRED/);
	assert.throws(() => parsePaymentRequired({ status: 402, getHeader: () => '%%%notbase64', body: null }), (e) => e.code === 'invalid_payment_required');
});

test('malformed and oversized base64 headers decode to null, never throw', () => {
	assert.equal(decodeBase64Json('!!!'), null);
	assert.equal(decodeBase64Json(Buffer.from('not json').toString('base64')), null);
	assert.equal(decodeBase64Json('A'.repeat(70 * 1024)), null);
	assert.deepEqual(decodeBase64Json(encodeBase64Json({ a: 'ü' })), { a: 'ü' });
});

test('PAYMENT-RESPONSE classification: settled, pending, rejected, unconfirmed', () => {
	const res = (obj) => (n) => (n === 'PAYMENT-RESPONSE' ? encodeBase64Json(obj) : null);
	const settled = parseSettlementResponse(res({ success: true, transaction: '0x' + 'a'.repeat(64), network: 'eip155:8453' }));
	assert.equal(classifyPaidResponse({ status: 200, settlement: settled }), 'settled');
	const pending = parseSettlementResponse(res({ success: false, errorReason: 'settlement_pending', transaction: '0x' + 'b'.repeat(64), network: 'eip155:8453' }));
	assert.equal(classifyPaidResponse({ status: 402, settlement: pending }), 'pending');
	assert.equal(classifyPaidResponse({ status: 402, settlement: { success: false, errorReason: 'settlement_pending' } }), 'rejected');
	assert.equal(classifyPaidResponse({ status: 200, settlement: { success: false, errorReason: 'x' } }), 'rejected');
	assert.equal(classifyPaidResponse({ status: 200, settlement: null }), 'unconfirmed');
	assert.equal(classifyPaidResponse({ status: 500, settlement: null }), 'rejected');
});

test('explorer links only for known networks and well-formed ids', () => {
	assert.equal(explorerUrl('eip155:8453', '0x' + 'a'.repeat(64)), `https://basescan.org/tx/0x${'a'.repeat(64)}`);
	assert.equal(explorerUrl('eip155:8453', 'javascript:alert(1)'), null);
	assert.equal(explorerUrl('eip155:999', '0x' + 'a'.repeat(64)), null);
	assert.equal(explorerUrl(SOLANA_MAINNET, '0x' + 'a'.repeat(64)), null);
});
