// Runnable x402 v2 seller for @three-ws/x402-payment-modal.
//
// What it does:
//   1. Protects GET /api/paid/hello with @x402/express (the official x402 v2
//      seller middleware): 402 + PAYMENT-REQUIRED until a PAYMENT-SIGNATURE
//      verifies, then runs the handler, settles through the facilitator, and
//      only releases the response once settlement succeeded (PAYMENT-RESPONSE).
//   2. Mounts the Solana checkout router at /api/x402-checkout, which builds the
//      SPL transfer the browser wallet signs. EVM payments never touch it.
//   3. Serves ./public so you can click through the flow in a browser.
//
// Configuration (environment, nothing has a mainnet default):
//   PAY_TO_EVM       0x… address that receives USDC on EVM_NETWORK
//   PAY_TO_SOLANA    base58 address that receives USDC on SOLANA_NETWORK
//                    (at least one of the two is required; the server refuses
//                    to start without a payee)
//   EVM_NETWORK      CAIP-2, default eip155:84532 (Base Sepolia). eip155:8453 = Base mainnet.
//   SOLANA_NETWORK   CAIP-2, default devnet. solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp = mainnet.
//   FACILITATOR_URL  default https://x402.org/facilitator (testnets only).
//   SOLANA_RPC_URL   RPC used by the checkout router to build transactions.
//   PRICE            default $0.01
//
//   PAY_TO_EVM=0xYourAddress npm start   → open http://localhost:3000

import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { ExactSvmScheme } from '@x402/svm/exact/server';
// In this repo the router is imported from source. Copied out on its own, use
// '@three-ws/x402-payment-modal/server/express' instead.
import { x402CheckoutRouter } from '../../server/express.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

/**
 * Build the seller app. Exported so the package's tests run the attack table
 * against exactly this code.
 *
 * @param {object} cfg
 * @param {string} [cfg.payToEvm]
 * @param {string} [cfg.payToSolana]
 * @param {string} [cfg.evmNetwork]
 * @param {string} [cfg.solanaNetwork]
 * @param {string} [cfg.price]
 * @param {object} cfg.facilitator   a FacilitatorClient (HTTPFacilitatorClient in production)
 * @param {string} [cfg.solanaRpcUrl]
 */
export function createApp({ payToEvm, payToSolana, evmNetwork = 'eip155:84532', solanaNetwork = SOLANA_DEVNET, price = '$0.01', facilitator, solanaRpcUrl }) {
	if (!payToEvm && !payToSolana) {
		throw new Error('Set PAY_TO_EVM and/or PAY_TO_SOLANA: there is no default payee.');
	}
	if (payToEvm && !/^0x[0-9a-fA-F]{40}$/.test(payToEvm)) throw new Error('PAY_TO_EVM is not an EVM address');
	if (payToSolana && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payToSolana)) throw new Error('PAY_TO_SOLANA is not a Solana address');

	const server = new x402ResourceServer(facilitator);
	const accepts = [];
	if (payToEvm) {
		server.register(evmNetwork, new ExactEvmScheme());
		accepts.push({ scheme: 'exact', price, network: evmNetwork, payTo: payToEvm, maxTimeoutSeconds: 60 });
	}
	if (payToSolana) {
		server.register(solanaNetwork, new ExactSvmScheme());
		accepts.push({ scheme: 'exact', price, network: solanaNetwork, payTo: payToSolana, maxTimeoutSeconds: 60 });
	}

	const app = express();
	app.disable('x-powered-by');

	// Browsers can only pay a cross-origin seller that exposes PAYMENT-REQUIRED /
	// PAYMENT-RESPONSE and allows PAYMENT-SIGNATURE.
	app.use((req, res, next) => {
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Headers', 'content-type, payment-signature');
		res.setHeader('Access-Control-Expose-Headers', 'PAYMENT-REQUIRED, PAYMENT-RESPONSE');
		if (req.method === 'OPTIONS') return res.status(204).end();
		next();
	});

	app.use('/api/x402-checkout', express.json(), x402CheckoutRouter({ rpcUrl: solanaRpcUrl, devnetRpcUrl: solanaRpcUrl }));

	app.use(
		paymentMiddleware(
			{
				'GET /api/paid/hello': { accepts, description: 'A friendly hello, paid per call in USDC.', mimeType: 'application/json' },
			},
			server,
		),
	);
	app.get('/api/paid/hello', (_req, res) => res.json({ message: 'Hello, thanks for paying!' }));
	app.use('/modal', express.static(join(__dirname, '../../src')));
	app.use(express.static(join(__dirname, 'public')));
	return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const app = createApp({
		payToEvm: process.env.PAY_TO_EVM,
		payToSolana: process.env.PAY_TO_SOLANA,
		evmNetwork: process.env.EVM_NETWORK,
		solanaNetwork: process.env.SOLANA_NETWORK,
		price: process.env.PRICE,
		solanaRpcUrl: process.env.SOLANA_RPC_URL,
		facilitator: new HTTPFacilitatorClient({ url: process.env.FACILITATOR_URL || 'https://x402.org/facilitator' }),
	});
	const port = Number(process.env.PORT) || 3000;
	app.listen(port, () => console.log(`x402 seller example on http://localhost:${port} (paid route GET /api/paid/hello)`));
}
