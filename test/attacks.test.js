// Attack table A1–A14 (agenti docs/x402-correctness.md §6) against the seller
// this package ships as an example (examples/server-express/server.js), with
// real EIP-3009 signatures and MAINNET constants: Base USDC
// 0x8335…2913, domain "USD Coin"/"2". The facilitator runs the official
// @x402/evm verify/settle code; the chain is simulated in harness.js.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { createApp } from '../examples/server-express/server.js';
import { buildEvmAuthorization, encodeBase64Json, decodeBase64Json } from '../src/protocol.js';
import { BASE, createChain, evmFacilitatorSigner, inProcessFacilitator, listen } from './harness.js';

const buyer = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const payTo = privateKeyToAccount(generatePrivateKey()).address;
const payToB = privateKeyToAccount(generatePrivateKey()).address;
const attacker = privateKeyToAccount(generatePrivateKey()).address;
const chain = createChain();
const hooks = {};
const facilitator = inProcessFacilitator({ evmSigner: evmFacilitatorSigner(chain), hooks });
let a; // $0.01 to payTo
let b; // $0.02 to payToB
const PATH = '/api/paid/hello';

before(async () => {
	a = await listen(createApp({ payToEvm: payTo, evmNetwork: BASE, price: '$0.01', facilitator }));
	b = await listen(createApp({ payToEvm: payToB, evmNetwork: BASE, price: '$0.02', facilitator }));
});
after(async () => {
	await a?.close();
	await b?.close();
});

async function challenge(url = a.url, init = {}) {
	const res = await fetch(url + PATH, init);
	assert.equal(res.status, 402);
	return decodeBase64Json(res.headers.get('payment-required'));
}

// Sign the given authorization the way a wallet would; `domain`/`signer` can be tampered.
async function sign(pr, { accept = pr.accepts[0], mutate = (x) => x, signer = buyer, domainName } = {}) {
	const { authorization, typedData } = buildEvmAuthorization({ accept: pr.accepts[0], from: buyer.address });
	const auth = mutate({ ...authorization });
	const { EIP712Domain, ...types } = typedData.types;
	const signature = await signer.signTypedData({
		domain: { ...typedData.domain, ...(domainName ? { name: domainName } : {}) },
		types,
		primaryType: typedData.primaryType,
		message: { ...auth, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore) },
	});
	return { x402Version: 2, resource: pr.resource, accepted: accept, payload: { signature, authorization: auth } };
}

const pay = (payload, url = a.url) =>
	fetch(url + PATH, { headers: { 'PAYMENT-SIGNATURE': typeof payload === 'string' ? payload : encodeBase64Json(payload) } });

async function expectRejected(res) {
	assert.ok([400, 402].includes(res.status), `status ${res.status}`);
	const body = await res.text();
	assert.doesNotMatch(body, /thanks for paying/);
}

test('A1: no PAYMENT-SIGNATURE → 402 with a valid base64 PAYMENT-REQUIRED (v2, CAIP-2, atomic amount)', async () => {
	const pr = await challenge();
	assert.equal(pr.x402Version, 2);
	assert.equal(pr.accepts[0].network, 'eip155:8453');
	assert.equal(pr.accepts[0].amount, '10000');
	assert.equal(pr.accepts[0].asset, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
	assert.deepEqual(pr.accepts[0].extra, { name: 'USD Coin', version: '2' });
	assert.equal(pr.accepts[0].payTo, payTo);
});

test('the example seller exposes the x402 headers to browsers (CORS)', async () => {
	const res = await fetch(a.url + PATH);
	assert.match(res.headers.get('access-control-expose-headers'), /PAYMENT-REQUIRED/);
	assert.match(res.headers.get('access-control-expose-headers'), /PAYMENT-RESPONSE/);
	const pre = await fetch(a.url + PATH, { method: 'OPTIONS' });
	assert.match(pre.headers.get('access-control-allow-headers'), /payment-signature/i);
});

test('A2: malformed base64, non-JSON and a >16 KB header → 400/402, no crash', async () => {
	await expectRejected(await pay('%%%not-base64%%%'));
	await expectRejected(await pay(Buffer.from('{not json').toString('base64')));
	// Node's HTTP parser answers 431 (headers too large) before any handler runs.
	const big = await pay('A'.repeat(17 * 1024));
	assert.ok([400, 402, 431].includes(big.status), `status ${big.status}`);
	assert.doesNotMatch(await big.text(), /thanks for paying/);
	assert.equal((await fetch(a.url + PATH)).status, 402, 'still serving');
});

test('happy path: a correct payment gets content and a successful PAYMENT-RESPONSE', async () => {
	const pr = await challenge();
	const res = await pay(await sign(pr));
	assert.equal(res.status, 200);
	assert.match(await res.text(), /thanks for paying/);
	const settle = decodeBase64Json(res.headers.get('payment-response'));
	assert.equal(settle.success, true);
	assert.match(settle.transaction, /^0x[0-9a-f]{64}$/);
});

test('A3: amount one atomic unit low → rejected', async () => {
	const pr = await challenge();
	const low = { ...pr.accepts[0], amount: '9999' };
	await expectRejected(await pay(await sign(pr, { accept: low, mutate: (x) => ({ ...x, value: '9999' }) })));
	await expectRejected(await pay(await sign(pr, { mutate: (x) => ({ ...x, value: '9999' }) })));
});

test('A4: payTo changed to the attacker → rejected', async () => {
	const pr = await challenge();
	const evil = { ...pr.accepts[0], payTo: attacker };
	await expectRejected(await pay(await sign(pr, { accept: evil, mutate: (x) => ({ ...x, to: attacker }) })));
	await expectRejected(await pay(await sign(pr, { mutate: (x) => ({ ...x, to: attacker }) })));
});

test('A5: look-alike asset → rejected', async () => {
	const pr = await challenge();
	const fake = { ...pr.accepts[0], asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02914' };
	await expectRejected(await pay(await sign(pr, { accept: fake })));
});

test('A6: testnet payment to a mainnet route → rejected', async () => {
	const pr = await challenge();
	const sepolia = { ...pr.accepts[0], network: 'eip155:84532', asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', extra: { name: 'USDC', version: '2' } };
	await expectRejected(await pay(await sign(pr, { accept: sepolia })));
	// and a signature over the wrong EIP-712 domain name ("USDC" on Base mainnet)
	await expectRejected(await pay(await sign(pr, { domainName: 'USDC' })));
});

test('A7: signature by a different key than `from` → rejected', async () => {
	const pr = await challenge();
	await expectRejected(await pay(await sign(pr, { signer: stranger })));
});

test('A8: expired validBefore / future validAfter → rejected', async () => {
	const pr = await challenge();
	const now = Math.floor(Date.now() / 1000);
	await expectRejected(await pay(await sign(pr, { mutate: (x) => ({ ...x, validBefore: String(now - 5) }) })));
	await expectRejected(await pay(await sign(pr, { mutate: (x) => ({ ...x, validAfter: String(now + 3600) }) })));
});

test('A9: replay after success → rejected, no second response', async () => {
	const pr = await challenge();
	const payload = await sign(pr);
	const first = await pay(payload);
	assert.equal(first.status, 200);
	await first.text();
	await expectRejected(await pay(payload));
});

test('A10: the same payload twice concurrently → exactly one 200', async () => {
	const pr = await challenge();
	const payload = await sign(pr);
	const results = await Promise.all([pay(payload), pay(payload), pay(payload)]);
	const bodies = await Promise.all(results.map((r) => r.text()));
	assert.equal(results.filter((r) => r.status === 200).length, 1, results.map((r) => r.status).join(','));
	assert.equal(bodies.filter((t) => /thanks for paying/.test(t)).length, 1);
});

test('A11: a payment made for route A sent to route B → rejected', async () => {
	const pr = await challenge(a.url);
	await expectRejected(await pay(await sign(pr), b.url));
});

test('A12: facilitator settle fails or throws → no content (402/5xx)', async () => {
	for (const settle of [
		async () => ({ success: false, errorReason: 'unexpected_settle_error', transaction: '', network: BASE }),
		async () => {
			throw new Error('facilitator timeout');
		},
	]) {
		hooks.settle = settle;
		try {
			const pr = await challenge();
			const res = await pay(await sign(pr));
			assert.ok(res.status === 402 || res.status >= 500, `status ${res.status}`);
			assert.doesNotMatch(await res.text(), /thanks for paying/);
		} finally {
			hooks.settle = undefined;
		}
	}
});

test('A13: an x402Version 1 payload → rejected', async () => {
	const pr = await challenge();
	const v1 = { ...(await sign(pr)), x402Version: 1, scheme: 'exact', network: 'base' };
	await expectRejected(await pay(v1));
});

test('A14: a price injected via query, header or body is ignored', async () => {
	const res = await fetch(`${a.url}${PATH}?price=0.000001&amount=1`, { headers: { 'x-price': '$0.000001', 'x-amount': '1', 'content-type': 'application/json' } });
	assert.equal(res.status, 402);
	assert.equal(decodeBase64Json(res.headers.get('payment-required')).accepts[0].amount, '10000');
});

test('the example refuses to start without a payee (no default payTo)', () => {
	assert.throws(() => createApp({ facilitator }), /no default payee/);
	assert.throws(() => createApp({ payToEvm: 'nope', facilitator }), /not an EVM address/);
});

test('solana-crypto-paywall example: fails closed without a payee, payee settable from loopback only', async () => {
	const { createApp: createPaywall } = await import('../examples/solana-crypto-paywall/server.mjs');
	const svmFacilitator = { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', extra: { feePayer: 'EwWqGE4ZFKLofuestmU4LDdK7XM1N4ALgdZccwYugwGd' } }], extensions: [], signers: {} }), verify: async () => ({ isValid: false }), settle: async () => ({ success: false }) };
	const app = await listen(createPaywall({ facilitator: svmFacilitator, fetchPrices: async () => [{ id: 'bitcoin' }] }));
	try {
		const post = (body) => fetch(`${app.url}/api/paid/crypto`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
		const unset = await post({ ids: ['btc'] });
		assert.equal(unset.status, 503);
		assert.doesNotMatch(await unset.text(), /bitcoin/);
		const payee = '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4';
		const cfg = await fetch(`${app.url}/api/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payTo: payee }) });
		assert.equal(cfg.status, 200);
		const res = await post({ ids: ['btc'] });
		assert.equal(res.status, 402);
		const pr = decodeBase64Json(res.headers.get('payment-required'));
		assert.equal(pr.accepts[0].payTo, payee);
		assert.equal(pr.accepts[0].network, 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', 'devnet unless mainnet is chosen on purpose');
		assert.equal(pr.accepts[0].extra.feePayer, 'EwWqGE4ZFKLofuestmU4LDdK7XM1N4ALgdZccwYugwGd', 'fee payer comes from the facilitator');
		assert.doesNotMatch(await res.text(), /bitcoin/);
	} finally {
		await app.close();
	}
});
