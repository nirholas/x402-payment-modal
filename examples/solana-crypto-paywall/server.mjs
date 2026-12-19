// Runnable demo: a free crypto-price API paywalled with x402 v2 on Solana,
// served to @three-ws/x402-payment-modal.
//
//   1. The modal (served from this repo's src/) drives 402 -> wallet connect ->
//      sign -> settle with zero wallet code on the page.
//   2. CoinGecko prices are released only after the payment verifies AND settles,
//      enforced by @x402/express (the official x402 v2 seller middleware).
//   3. The payout wallet is set at runtime from the page. Only requests from
//      this machine (loopback) may set it, so a deployed copy cannot have its
//      payee swapped by a stranger. Until it is set, the paid route answers 503.
//
// Network: Solana devnet unless SOLANA_NETWORK=mainnet is set on purpose.
// Facilitator: PayAI (no key) unless X402_FACILITATOR_URL is set. The fee payer
// comes from the facilitator's /supported answer, not from this file.
//
//   node examples/solana-crypto-paywall/server.mjs   -> open http://localhost:4021

import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactSvmScheme } from '@x402/svm/exact/server';
// In-repo: import from source. Standalone: '@three-ws/x402-payment-modal/server/express'.
import { x402CheckoutRouter } from '../../server/express.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4021;
const NETWORKS = {
	mainnet: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
	devnet: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
};
const PRICE_USD = '0.01';

const isValidSolanaAddress = (addr) => typeof addr === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr);
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

// CoinGecko ids the picker offers, plus a few ticker aliases so callers can pass
// "btc" instead of "bitcoin". Display metadata keeps the UI honest without a
// second API round-trip.
const COIN_META = {
	bitcoin: { symbol: 'BTC', name: 'Bitcoin' },
	ethereum: { symbol: 'ETH', name: 'Ethereum' },
	solana: { symbol: 'SOL', name: 'Solana' },
	dogecoin: { symbol: 'DOGE', name: 'Dogecoin' },
	ripple: { symbol: 'XRP', name: 'XRP' },
	cardano: { symbol: 'ADA', name: 'Cardano' },
	'usd-coin': { symbol: 'USDC', name: 'USD Coin' },
	'avalanche-2': { symbol: 'AVAX', name: 'Avalanche' },
};
const TICKER_ALIASES = {
	btc: 'bitcoin', eth: 'ethereum', sol: 'solana', doge: 'dogecoin',
	xrp: 'ripple', ada: 'cardano', usdc: 'usd-coin', avax: 'avalanche-2',
};

function normalizeIds(raw) {
	const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
	const seen = new Set();
	const out = [];
	for (const item of list) {
		const id = String(item || '').toLowerCase().trim();
		const resolved = TICKER_ALIASES[id] || id;
		if (!/^[a-z0-9-]{1,40}$/.test(resolved) || seen.has(resolved)) continue;
		seen.add(resolved);
		out.push(resolved);
		if (out.length >= 12) break;
	}
	return out;
}

async function fetchCoinGeckoPrices(ids) {
	const url =
		'https://api.coingecko.com/api/v3/simple/price' +
		`?ids=${encodeURIComponent(ids.join(','))}` +
		'&vs_currencies=usd&include_24hr_change=true&include_market_cap=true&include_last_updated_at=true';
	const r = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
	if (!r.ok) {
		const err = new Error(`CoinGecko responded ${r.status}`);
		err.status = 503;
		err.code = 'data_unavailable';
		throw err;
	}
	const data = await r.json();
	const coins = ids
		.filter((id) => data[id])
		.map((id) => {
			const meta = COIN_META[id] || { symbol: id.toUpperCase().slice(0, 6), name: id };
			const d = data[id];
			return {
				id,
				symbol: meta.symbol,
				name: meta.name,
				price_usd: d.usd ?? null,
				change_24h: d.usd_24h_change ?? null,
				market_cap: d.usd_market_cap ?? null,
				updated_at: d.last_updated_at ? new Date(d.last_updated_at * 1000).toISOString() : null,
			};
		});
	if (!coins.length) {
		const err = new Error('no live prices returned for the requested coins');
		err.status = 503;
		err.code = 'data_unavailable';
		throw err;
	}
	return coins;
}

// ── App ──────────────────────────────────────────────────────────────────────
/**
 * @param {object} cfg
 * @param {object} cfg.facilitator  FacilitatorClient (HTTPFacilitatorClient in production)
 * @param {'mainnet'|'devnet'} [cfg.network]
 * @param {string} [cfg.rpcUrl]     Solana RPC for the checkout router
 * @param {(ids: string[]) => Promise<object[]>} [cfg.fetchPrices]
 */
export function createApp({ facilitator, network = 'devnet', rpcUrl, fetchPrices = fetchCoinGeckoPrices }) {
	const caip2 = NETWORKS[network];
	if (!caip2) throw new Error(`SOLANA_NETWORK must be mainnet or devnet, got ${network}`);
	const merchant = { payTo: null, updatedAt: null };

	const app = express();
	app.disable('x-powered-by');
	app.use((req, res, next) => {
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Headers', 'content-type, payment-signature');
		res.setHeader('Access-Control-Expose-Headers', 'PAYMENT-REQUIRED, PAYMENT-RESPONSE');
		if (req.method === 'OPTIONS') return res.status(204).end();
		next();
	});
	app.use(express.json());

	// Solana checkout endpoint the modal POSTs to (prepare). Wallets only sign,
	// so the package builds the SPL transfer here.
	app.use('/api/x402-checkout', x402CheckoutRouter({ rpcUrl, devnetRpcUrl: rpcUrl }));

	app.get('/api/config', (_req, res) => {
		res.json({
			configured: Boolean(merchant.payTo),
			payTo: merchant.payTo,
			updatedAt: merchant.updatedAt,
			network: caip2,
			asset: 'USDC',
			priceUsd: PRICE_USD,
			coins: Object.entries(COIN_META).map(([id, m]) => ({ id, ...m })),
		});
	});
	app.post('/api/config', (req, res) => {
		if (!isLoopback(req)) {
			return res.status(403).json({ error: 'forbidden', error_description: 'the payout wallet can only be set from this machine' });
		}
		const payTo = String(req.body?.payTo || '').trim();
		if (!isValidSolanaAddress(payTo)) {
			return res.status(400).json({ error: 'invalid_address', error_description: 'payTo must be a valid base58 Solana address' });
		}
		merchant.payTo = payTo;
		merchant.updatedAt = new Date().toISOString();
		res.json({ configured: true, payTo, updatedAt: merchant.updatedAt });
	});

	// Fail closed: no payee, no challenge and no content.
	app.post('/api/paid/crypto', (req, res, next) => {
		if (!merchant.payTo) {
			return res.status(503).json({ error: 'payout_not_configured', error_description: 'Set a payout address first (POST /api/config from this machine).' });
		}
		next();
	});

	const server = new x402ResourceServer(facilitator).register(caip2, new ExactSvmScheme());
	app.use(
		paymentMiddleware(
			{
				'POST /api/paid/crypto': {
					accepts: { scheme: 'exact', price: `$${PRICE_USD}`, network: caip2, payTo: () => merchant.payTo, maxTimeoutSeconds: 60 },
					description: `Live crypto prices (CoinGecko), $${PRICE_USD} USDC on Solana.`,
					mimeType: 'application/json',
				},
			},
			server,
		),
	);

	// Runs only after the payment verified; @x402/express settles before the
	// response is released and withholds it if settlement fails.
	app.post('/api/paid/crypto', async (req, res) => {
		const ids = normalizeIds(req.body?.ids);
		if (!ids.length) {
			return res.status(400).json({ error: 'invalid_request', error_description: 'provide a non-empty `ids` array of CoinGecko ids' });
		}
		try {
			const coins = await fetchPrices(ids);
			res.setHeader('cache-control', 'no-store');
			res.json({ asof: new Date().toISOString(), base: 'usd', source: 'coingecko', coins });
		} catch (err) {
			res.status(err.status || 503).json({ error: err.code || 'data_unavailable', error_description: err.message });
		}
	});

	app.use('/modal', express.static(join(__dirname, '../../src')));
	app.use(express.static(join(__dirname, 'public')));
	return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const network = process.env.SOLANA_NETWORK || 'devnet';
	const app = createApp({
		network,
		rpcUrl: process.env.SOLANA_RPC_URL,
		facilitator: new HTTPFacilitatorClient({ url: process.env.X402_FACILITATOR_URL || 'https://facilitator.payai.network' }),
	});
	app.listen(PORT, '127.0.0.1', () => {
		console.log(`x402 Solana crypto paywall (${network}) on http://localhost:${PORT}`);
		console.log('  set the payout wallet in the page, then pay');
	});
}
