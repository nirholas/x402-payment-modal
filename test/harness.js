// Test harness: a real x402 v2 seller (@x402/express) whose facilitator runs the
// official @x402/evm and @x402/svm verification code in-process. Only the chain
// is simulated: the EVM signer recovers signatures against the MAINNET USDC
// EIP-712 domain ("USD Coin"/"2", the on-chain value) and tracks used nonces;
// the SVM signer co-signs as the fee payer and pretends to broadcast. Nothing
// here touches a network or holds funds.

import { createServer } from 'node:http';
import { x402Facilitator } from '@x402/core/facilitator';
import { ExactEvmScheme as EvmFacilitator } from '@x402/evm/exact/facilitator';
import { ExactSvmScheme as SvmFacilitator } from '@x402/svm/exact/facilitator';
import {
	verifyTypedData,
	decodeFunctionData,
	encodeFunctionResult,
	getAddress,
	keccak256,
	toHex,
} from 'viem';

export const BASE = 'eip155:8453';
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const ARB_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
export const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const SOL_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// What the USDC contracts on mainnet actually report (eth_call name()/version()).
const ONCHAIN_DOMAIN = {
	[BASE_USDC.toLowerCase()]: { name: 'USD Coin', version: '2', chainId: 8453 },
	[ARB_USDC.toLowerCase()]: { name: 'USD Coin', version: '2', chainId: 42161 },
};

const usdcAbi = [
	{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ type: 'uint256' }] },
	{ type: 'function', name: 'name', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
	{ type: 'function', name: 'version', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
	{ type: 'function', name: 'authorizationState', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }, { name: 'n', type: 'bytes32' }], outputs: [{ type: 'bool' }] },
];

const authTypes = {
	TransferWithAuthorization: [
		{ name: 'from', type: 'address' },
		{ name: 'to', type: 'address' },
		{ name: 'value', type: 'uint256' },
		{ name: 'validAfter', type: 'uint256' },
		{ name: 'validBefore', type: 'uint256' },
		{ name: 'nonce', type: 'bytes32' },
	],
};

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58(bytes) {
	let n = 0n;
	for (const b of bytes) n = (n << 8n) | BigInt(b);
	let out = '';
	while (n > 0n) {
		out = B58[Number(n % 58n)] + out;
		n /= 58n;
	}
	for (const b of bytes) {
		if (b !== 0) break;
		out = '1' + out;
	}
	return out;
}

/** Simulated chain behaviour shared by the stub signers; tests flip `mode`. */
export function createChain() {
	return {
		mode: 'ok', // 'ok' | 'pending' | 'revert'
		usedNonces: new Set(),
		broadcasts: [],
	};
}

// Recover an EIP-3009 authorization against the token's real on-chain domain,
// the way the USDC contract would inside transferWithAuthorization.
async function contractAccepts(chain, asset, args) {
	const [from, to, value, validAfter, validBefore, nonce, v, r, s] = args;
	const dom = ONCHAIN_DOMAIN[String(asset).toLowerCase()];
	if (!dom) throw new Error('execution reverted: not USDC');
	const now = BigInt(Math.floor(Date.now() / 1000));
	if (now <= validAfter || now >= validBefore) throw new Error('execution reverted: authorization not valid now');
	if (chain.usedNonces.has(`${from.toLowerCase()}:${nonce}`)) throw new Error('execution reverted: authorization is used');
	const signature = typeof v === 'number' ? `${r}${s.slice(2)}${v.toString(16).padStart(2, '0')}` : v;
	const ok = await verifyTypedData({
		address: from,
		domain: { ...dom, verifyingContract: getAddress(asset) },
		types: authTypes,
		primaryType: 'TransferWithAuthorization',
		message: { from, to, value, validAfter, validBefore, nonce },
		signature,
	});
	if (!ok) throw new Error('execution reverted: invalid signature');
	return { from, nonce };
}

export function evmFacilitatorSigner(chain) {
	const facilitatorAddress = '0x00000000000000000000000000000000000fac11';
	return {
		getAddresses: () => [facilitatorAddress],
		async getCode({ address }) {
			return ONCHAIN_DOMAIN[address.toLowerCase()] ? '0x6080' : undefined;
		},
		verifyTypedData: (args) => verifyTypedData(args),
		async readContract({ address, functionName, args }) {
			if (functionName === 'transferWithAuthorization') {
				await contractAccepts(chain, address, args);
				return undefined;
			}
			if (functionName === 'tryAggregate') {
				const [, calls] = args;
				return calls.map(({ callData }) => {
					try {
						const { functionName: fn, args: a } = decodeFunctionData({ abi: usdcAbi, data: callData });
						const result =
							fn === 'balanceOf' ? 10n ** 12n
								: fn === 'name' ? 'USD Coin'
									: fn === 'version' ? '2'
										: chain.usedNonces.has(`${a[0].toLowerCase()}:${a[1]}`);
						return { success: true, returnData: encodeFunctionResult({ abi: usdcAbi, functionName: fn, result }) };
					} catch {
						return { success: false, returnData: '0x' };
					}
				});
			}
			if (functionName === 'balanceOf') return 10n ** 12n;
			if (functionName === 'authorizationState') return chain.usedNonces.has(`${args[0].toLowerCase()}:${args[1]}`);
			throw new Error(`unexpected readContract ${functionName}`);
		},
		async writeContract({ address, functionName, args }) {
			if (functionName !== 'transferWithAuthorization') throw new Error(`unexpected write ${functionName}`);
			const { from, nonce } = await contractAccepts(chain, address, args);
			// The chain serializes transactions: re-check after the await so two
			// concurrent settles of one authorization cannot both land.
			const key = `${from.toLowerCase()}:${nonce}`;
			if (chain.usedNonces.has(key)) throw new Error('execution reverted: authorization is used');
			chain.usedNonces.add(key);
			const hash = keccak256(toHex(`${from}:${nonce}`));
			chain.broadcasts.push(hash);
			return hash;
		},
		async sendTransaction() {
			throw new Error('unexpected sendTransaction');
		},
		async waitForTransactionReceipt() {
			if (chain.mode === 'pending') throw new Error('timed out waiting for receipt');
			return { status: chain.mode === 'revert' ? 'reverted' : 'success' };
		},
	};
}

export function svmFacilitatorSigner(chain, web3, feePayerKeypair) {
	const feePayer = feePayerKeypair.publicKey.toBase58();
	return {
		getAddresses: () => [feePayer],
		async signTransaction(txB64) {
			const tx = web3.VersionedTransaction.deserialize(Buffer.from(txB64, 'base64'));
			await tx.sign([feePayerKeypair]);
			return Buffer.from(tx.serialize()).toString('base64');
		},
		async simulateTransaction() {},
		async sendTransaction(txB64) {
			const tx = web3.VersionedTransaction.deserialize(Buffer.from(txB64, 'base64'));
			const sig = base58(tx.signatures[0]);
			if (chain.broadcasts.includes(sig)) throw new Error('This transaction has already been processed');
			chain.broadcasts.push(sig);
			return sig;
		},
		async confirmTransaction() {
			if (chain.mode === 'pending') throw new Error('confirmation timed out');
			if (chain.mode === 'revert') throw new Error('transaction failed');
			return { slot: 1 };
		},
	};
}

/**
 * A FacilitatorClient for x402ResourceServer backed by the real facilitator
 * schemes. `hooks.settle` lets a test replace settlement (e.g. throw).
 */
export function inProcessFacilitator({ evmSigner, svmSigner, hooks = {} }) {
	const fac = new x402Facilitator();
	if (evmSigner) fac.register([BASE, 'eip155:42161'], new EvmFacilitator(evmSigner));
	if (svmSigner) fac.register([SOLANA], new SvmFacilitator(svmSigner));
	const calls = { verify: 0, settle: 0 };
	return {
		calls,
		verify: (p, r) => {
			calls.verify++;
			return fac.verify(p, r);
		},
		settle: (p, r) => {
			calls.settle++;
			return hooks.settle ? hooks.settle(p, r, fac) : fac.settle(p, r);
		},
		getSupported: async () => fac.getSupported(),
	};
}

/** Listen on an ephemeral port; resolves to { url, close }. */
export function listen(app) {
	return new Promise((resolve) => {
		const server = createServer(app).listen(0, '127.0.0.1', () => {
			const { port } = server.address();
			resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) });
		});
	});
}

/**
 * Minimal Solana JSON-RPC for the checkout backend: every token account exists
 * unless listed in `missing`, and blockhashes are random.
 */
export function fakeSolanaRpc({ missing = new Set(), tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' } = {}) {
	return (req, res) => {
		let body = '';
		req.on('data', (c) => (body += c));
		req.on('end', () => {
			const { id, method, params } = JSON.parse(body);
			let result;
			if (method === 'getLatestBlockhash') {
				const bytes = new Uint8Array(32);
				crypto.getRandomValues(bytes);
				result = { context: { slot: 1 }, value: { blockhash: base58(bytes), lastValidBlockHeight: 1000 } };
			} else if (method === 'getAccountInfo') {
				result = missing.has(params[0])
					? { context: { slot: 1 }, value: null }
					: { context: { slot: 1 }, value: { data: ['', 'base64'], executable: false, lamports: 2039280, owner: tokenProgram, rentEpoch: 0, space: 165 } };
			} else {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `unsupported ${method}` } }));
				return;
			}
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
		});
	};
}
