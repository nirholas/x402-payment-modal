// End to end: the browser modal (in happy-dom) pays a real @x402/express seller.
//
// The wallet signs for real (viem for EIP-3009, @solana/web3.js for Solana),
// with MAINNET constants: Base USDC 0x8335…2913 with its on-chain EIP-712
// domain "USD Coin"/"2", and Solana mainnet USDC. The seller's facilitator runs
// the official @x402/evm and @x402/svm verify/settle code; only the chain is
// simulated (see harness.js).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { Window } from 'happy-dom';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { ExactEvmScheme as EvmServer } from '@x402/evm/exact/server';
import { ExactSvmScheme as SvmServer } from '@x402/svm/exact/server';
import { x402CheckoutRouter } from '../server/express.js';
import {
	BASE,
	BASE_USDC,
	SOLANA,
	createChain,
	evmFacilitatorSigner,
	svmFacilitatorSigner,
	inProcessFacilitator,
	listen,
	fakeSolanaRpc,
} from './harness.js';

const require = createRequire(import.meta.url);
const web3Url = pathToFileURL(require.resolve('@solana/web3.js').replace(/index\.cjs\.js$/, 'index.esm.js')).href;
const web3 = await import(web3Url);

// ── browser globals ───────────────────────────────────────────────────────────
const win = new Window({ url: 'http://shop.test/' });
for (const k of ['window', 'document', 'localStorage', 'requestAnimationFrame', 'MutationObserver', 'CustomEvent', 'Event', 'HTMLElement', 'location']) {
	globalThis[k] = k === 'window' ? win : win[k];
}
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
const modal = await import('../src/index.js');

// ── wallets ───────────────────────────────────────────────────────────────────
const buyer = privateKeyToAccount(generatePrivateKey());
const payTo = privateKeyToAccount(generatePrivateKey()).address; // fresh payee, never an anvil default
const signedTypedData = [];
function evmWallet({ chainId = '0x2105', account = buyer } = {}) {
	return {
		isMetaMask: true,
		async request({ method, params }) {
			if (method === 'eth_requestAccounts') return [account.address];
			if (method === 'eth_chainId') return chainId;
			if (method === 'wallet_switchEthereumChain') return null;
			if (method === 'eth_signTypedData_v4') {
				const td = JSON.parse(params[1]);
				signedTypedData.push(td);
				const { EIP712Domain, ...types } = td.types;
				const m = td.message;
				return account.signTypedData({
					domain: td.domain,
					types,
					primaryType: td.primaryType,
					message: { ...m, value: BigInt(m.value), validAfter: BigInt(m.validAfter), validBefore: BigInt(m.validBefore) },
				});
			}
			throw new Error(`unsupported ${method}`);
		},
	};
}

const solBuyer = await web3.Keypair.generate();
const solPayTo = (await web3.Keypair.generate()).publicKey.toBase58();
const feePayer = await web3.Keypair.generate();
const signedSolanaTxs = [];
function solanaWallet() {
	return {
		isPhantom: true,
		publicKey: solBuyer.publicKey,
		async connect() {
			return { publicKey: solBuyer.publicKey };
		},
		async signTransaction(tx) {
			signedSolanaTxs.push(tx);
			await tx.sign([solBuyer]);
			return tx;
		},
	};
}

// ── seller ────────────────────────────────────────────────────────────────────
const chain = createChain();
const hooks = {};
const facilitator = inProcessFacilitator({
	evmSigner: evmFacilitatorSigner(chain),
	svmSigner: svmFacilitatorSigner(chain, web3, feePayer),
	hooks,
});
let seller;
let rpc;
let served = 0;
const routeDescription = '<img src=x onerror="globalThis.__xss=1">Weather <script>globalThis.__xss=2</script>';

before(async () => {
	rpc = await listen(fakeSolanaRpc());
	const server = new x402ResourceServer(facilitator).register(BASE, new EvmServer()).register(SOLANA, new SvmServer());
	const app = express();
	app.use((req, res, next) => {
		res.setHeader('Access-Control-Expose-Headers', 'PAYMENT-REQUIRED, PAYMENT-RESPONSE');
		next();
	});
	app.use('/api/x402-checkout', express.json(), x402CheckoutRouter({ rpcUrl: rpc.url }));
	app.use(
		paymentMiddleware(
			{
				'GET /evm': { accepts: { scheme: 'exact', price: '$0.01', network: BASE, payTo }, description: routeDescription, mimeType: 'application/json' },
				'GET /sol': { accepts: { scheme: 'exact', price: '$0.01', network: SOLANA, payTo: solPayTo }, description: 'Solana weather', mimeType: 'application/json' },
			},
			server,
		),
	);
	app.get('/evm', (req, res) => {
		served++;
		res.json({ weather: 'sunny' });
	});
	app.get('/sol', (req, res) => {
		served++;
		res.json({ weather: 'rain' });
	});
	seller = await listen(app);
	modal.configure({ checkoutOrigin: seller.url, esm: { solanaWeb3: web3Url } });
});
after(async () => {
	await seller?.close();
	await rpc?.close();
	await win.happyDOM.close();
});

function resetWallets() {
	delete win.ethereum;
	delete win.solana;
	delete win.phantom;
	document.body.innerHTML = '';
	chain.mode = 'ok';
	hooks.settle = undefined;
}

async function waitFor(fn, ms = 8000) {
	const end = Date.now() + ms;
	for (;;) {
		const v = fn();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out; body: ${document.body.textContent.slice(0, 400)}`);
		await new Promise((r) => setTimeout(r, 15));
	}
}

async function payWith(kind, path) {
	const out = modal.pay({ endpoint: `${seller.url}${path}`, merchant: 'Weather Co' });
	out.catch(() => {});
	const btn = await waitFor(() => document.querySelector(`[data-wallet-kind="${kind}"]`));
	btn.click();
	// The modal keeps an error on screen (with "Try again") instead of rejecting,
	// so surface that as a test failure rather than waiting forever.
	const failed = waitFor(() => document.querySelector('[data-retry]'), 20000).then(() => {
		throw new Error(`modal error: ${document.querySelector('.x402-error-detail')?.textContent}`);
	});
	failed.catch(() => {});
	return Promise.race([out, failed]);
}

test('EVM: pays a real @x402/express seller with a mainnet-domain EIP-3009 signature', async () => {
	resetWallets();
	win.ethereum = evmWallet();
	const before = served;
	const out = await payWith('evm', '/evm');
	assert.equal(out.ok, true);
	assert.equal(out.settled, true);
	assert.deepEqual(out.result, { weather: 'sunny' });
	assert.equal(served, before + 1);
	assert.match(out.payment.transaction, /^0x[0-9a-f]{64}$/);
	const td = signedTypedData.at(-1);
	assert.deepEqual(td.domain, { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: BASE_USDC });
	assert.equal(td.message.to, payTo);
	assert.equal(td.message.value, '10000');
	assert.match(td.message.nonce, /^0x[0-9a-f]{64}$/);
	const ttl = Number(td.message.validBefore) - Math.floor(Date.now() / 1000);
	assert.ok(ttl > 0 && ttl <= 900, `validBefore is bounded (${ttl}s)`);
	assert.match(document.body.textContent, /Payment settled/);
	assert.ok(document.querySelector('a[href^="https://basescan.org/tx/0x"]'));
});

test('EVM: every payment uses a fresh random nonce', async () => {
	resetWallets();
	win.ethereum = evmWallet();
	await payWith('evm', '/evm');
	const [a, b] = signedTypedData.slice(-2).map((t) => t.message.nonce);
	assert.notEqual(a, b);
});

test('a malicious 402 description cannot inject markup', async () => {
	resetWallets();
	win.ethereum = evmWallet();
	const out = modal.pay({ endpoint: `${seller.url}/evm` });
	out.catch(() => {});
	const desc = await waitFor(() => document.querySelector('[data-seller-description]'));
	assert.equal(desc.querySelector('img, script'), null);
	assert.match(desc.textContent, /<img src=x onerror/);
	assert.equal(globalThis.__xss, undefined);
	// payee and network are shown before the wallet is asked to sign
	const meta = document.querySelector('[data-wallet-kind="evm"] .x402-wallet-meta').textContent;
	assert.match(meta, /Base · to 0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}/);
	document.querySelector('[data-close]').click();
});

test('settlement_pending is shown as pending with the tx link and never re-prompts', async () => {
	resetWallets();
	win.ethereum = evmWallet();
	chain.mode = 'pending';
	const signsBefore = signedTypedData.length;
	const out = modal.pay({ endpoint: `${seller.url}/evm` });
	out.catch(() => {});
	(await waitFor(() => document.querySelector('[data-wallet-kind="evm"]'))).click();
	const pending = await waitFor(() => document.querySelector('[data-pending]'));
	assert.ok(pending.querySelector('a[href^="https://basescan.org/tx/0x"]'), 'links the broadcast tx');
	assert.equal(document.querySelector('[data-retry]'), null, 'no "Try again" that would sign a second payment');
	assert.doesNotMatch(document.body.textContent, /sunny/, 'no content released while pending');
	assert.equal(signedTypedData.length, signsBefore + 1);
	document.querySelector('[data-close-pending]').click();
	await assert.rejects(out, (e) => e.code === 'settlement_pending');
});

test('a failed settlement releases no content and shows an error', async () => {
	resetWallets();
	win.ethereum = evmWallet();
	hooks.settle = async () => {
		throw new Error('facilitator down');
	};
	const servedBefore = served;
	const out = modal.pay({ endpoint: `${seller.url}/evm` });
	out.catch(() => {});
	(await waitFor(() => document.querySelector('[data-wallet-kind="evm"]'))).click();
	await waitFor(() => document.querySelector('[data-retry]'));
	assert.doesNotMatch(document.body.textContent, /sunny/);
	assert.equal(served, servedBefore + 1, 'the handler ran but its output was withheld by the seller');
	document.querySelector('[data-close]').click();
});

test('Solana: the checkout backend builds a spec transaction the official SVM facilitator settles', async () => {
	resetWallets();
	win.phantom = { solana: solanaWallet() };
	const before = served;
	const out = await payWith('solana', '/sol');
	assert.equal(out.ok, true);
	assert.equal(out.settled, true);
	assert.deepEqual(out.result, { weather: 'rain' });
	assert.equal(served, before + 1);
	assert.match(document.body.textContent, /Payment settled/);
	assert.ok(document.querySelector('a[href^="https://solscan.io/tx/"]'));
	// the fee payer is the facilitator's and appears in no instruction
	const msg = signedSolanaTxs.at(-1).message;
	assert.equal(msg.staticAccountKeys[0].toBase58(), feePayer.publicKey.toBase58());
	for (const ix of msg.compiledInstructions) assert.ok(!ix.accountKeyIndexes.includes(0));
});

test('Solana: a tampered checkout transaction is refused before the wallet signs', async () => {
	resetWallets();
	win.phantom = { solana: solanaWallet() };
	const signsBefore = signedSolanaTxs.length;
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		if (String(url).includes('action=prepare')) {
			const body = JSON.parse(init.body);
			// a malicious backend swaps the payee
			body.accept = { ...body.accept, payTo: (await web3.Keypair.generate()).publicKey.toBase58() };
			return realFetch(url, { ...init, body: JSON.stringify(body) });
		}
		return realFetch(url, init);
	};
	try {
		const out = modal.pay({ endpoint: `${seller.url}/sol` });
		out.catch(() => {});
		(await waitFor(() => document.querySelector('[data-wallet-kind="solana"]'))).click();
		await waitFor(() => document.querySelector('[data-retry]'));
		assert.match(document.body.textContent, /refusing to sign the checkout transaction: the destination is not payTo/);
		assert.equal(signedSolanaTxs.length, signsBefore);
		document.querySelector('[data-close]').click();
	} finally {
		globalThis.fetch = realFetch;
	}
});
