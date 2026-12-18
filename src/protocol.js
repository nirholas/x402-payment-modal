// x402 v2 buyer-side protocol helpers for the browser modal.
//
// Pure and DOM-free so it runs (and is tested) in Node exactly as in a browser.
// It implements the buyer half of the x402 v2 HTTP transport:
//
//   seller → buyer  402 + PAYMENT-REQUIRED   base64(JSON PaymentRequired)
//   buyer  → seller PAYMENT-SIGNATURE        base64(JSON PaymentPayload)
//   seller → buyer  PAYMENT-RESPONSE         base64(JSON SettlementResponse)
//
// Spec: coinbase/x402 specs/x402-specification-v2.md, transports-v2/http.md,
// schemes/exact/scheme_exact_evm.md and scheme_exact_svm.md (pinned 0e6e8c5).
//
// Why hand-written instead of @x402/core/client: that client bundles zod and
// weighs ~460 KB minified, which is ten times this whole modal. The wire format
// here is small, and test/protocol.e2e.test.js proves it against a real
// @x402/express seller whose facilitator runs the official @x402/evm and
// @x402/svm verification code on real signatures.
//
// Everything a seller sends is untrusted. Nothing in this file trusts a label,
// a decimals value or an EIP-712 domain the seller supplies: assets are looked
// up in KNOWN_ASSETS (or a host-configured allowlist) and anything else is
// refused before a wallet is ever asked to sign.

export const X402_VERSION = 2;
export const HEADER_PAYMENT_REQUIRED = 'PAYMENT-REQUIRED';
export const HEADER_PAYMENT_SIGNATURE = 'PAYMENT-SIGNATURE';
export const HEADER_PAYMENT_RESPONSE = 'PAYMENT-RESPONSE';

export const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

// Largest maxTimeoutSeconds the modal will sign for. EIP-3009 validBefore is
// now + maxTimeoutSeconds, so this bounds how long a signed authorization stays
// spendable. The reference value is 60 s; 900 s leaves room for slow sellers.
export const MAX_TIMEOUT_SECONDS = 900;
// Headers above this are refused before base64-decoding (DoS guard).
const MAX_HEADER_BYTES = 64 * 1024;

export const NETWORKS = Object.freeze({
	'eip155:8453': { kind: 'evm', chainId: 8453, name: 'Base', explorer: 'https://basescan.org/tx/' },
	'eip155:42161': { kind: 'evm', chainId: 42161, name: 'Arbitrum', explorer: 'https://arbiscan.io/tx/' },
	'eip155:10': { kind: 'evm', chainId: 10, name: 'Optimism', explorer: 'https://optimistic.etherscan.io/tx/' },
	'eip155:84532': { kind: 'evm', chainId: 84532, name: 'Base Sepolia', testnet: true, explorer: 'https://sepolia.basescan.org/tx/' },
	[SOLANA_MAINNET]: { kind: 'svm', name: 'Solana', explorer: 'https://solscan.io/tx/' },
	[SOLANA_DEVNET]: { kind: 'svm', name: 'Solana devnet', testnet: true, explorer: 'https://solscan.io/tx/', explorerSuffix: '?cluster=devnet' },
});

export const USDC_MINT_SOLANA = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDC_MINT_SOLANA_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
export const THREE_MINT = 'FeMbDoX7R1Psc4GEcvJdsbNbZA3bfztcyDCatJVJpump';

// Assets the modal pays with out of the box, keyed by network then asset
// (EVM addresses lower-cased). For EVM USDC, `name`/`version` are the on-chain
// EIP-712 domain (read with eth_call name()/version(), 2026-12-18) and match
// @x402/evm's default-asset table; a test keeps the two in sync. Mainnet USDC
// on Base, Arbitrum and Optimism is "USD Coin"/"2"; Base Sepolia is "USDC"/"2".
export const KNOWN_ASSETS = Object.freeze({
	'eip155:8453': { '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': { symbol: 'USDC', decimals: 6, usd: true, name: 'USD Coin', version: '2' } },
	'eip155:42161': { '0xaf88d065e77c8cc2239327c5edb3a432268e5831': { symbol: 'USDC', decimals: 6, usd: true, name: 'USD Coin', version: '2' } },
	'eip155:10': { '0x0b2c639c533813f4aa9d7837caf62653d097ff85': { symbol: 'USDC', decimals: 6, usd: true, name: 'USD Coin', version: '2' } },
	'eip155:84532': { '0x036cbd53842c5426634e7929541ec2318f3dcf7e': { symbol: 'USDC', decimals: 6, usd: true, name: 'USDC', version: '2' } },
	[SOLANA_MAINNET]: {
		[USDC_MINT_SOLANA]: { symbol: 'USDC', decimals: 6, usd: true },
		[THREE_MINT]: { symbol: 'THREE', decimals: 6, usd: false, accent: '#7aa2ff', glyph: '◆' },
	},
	[SOLANA_DEVNET]: { [USDC_MINT_SOLANA_DEVNET]: { symbol: 'USDC', decimals: 6, usd: true } },
});

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EVM_ZERO = /^0x0{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ATOMIC = /^[1-9][0-9]{0,77}$/;

export function networkInfo(network) {
	return Object.prototype.hasOwnProperty.call(NETWORKS, network) ? NETWORKS[network] : null;
}

function assetKey(network, asset) {
	return networkInfo(network)?.kind === 'evm' ? String(asset).toLowerCase() : String(asset);
}

/**
 * Display + signing metadata for an asset, from KNOWN_ASSETS or the host's
 * allowlist (`extraAssets`: [{ network, asset, symbol, decimals, usd?, name?, version? }]).
 * Never from the seller.
 */
export function assetInfo(network, asset, extraAssets = []) {
	if (typeof asset !== 'string') return null;
	const key = assetKey(network, asset);
	const known = KNOWN_ASSETS[network]?.[key];
	if (known) return known;
	for (const a of extraAssets || []) {
		if (a && a.network === network && assetKey(network, a.asset) === key) {
			return { symbol: String(a.symbol || 'TOKEN'), decimals: Number(a.decimals ?? 6), usd: !!a.usd, name: a.name, version: a.version };
		}
	}
	return null;
}

function utf8ToBase64(str) {
	if (typeof Buffer !== 'undefined') return Buffer.from(str, 'utf8').toString('base64');
	const bytes = new TextEncoder().encode(str);
	let bin = '';
	for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
	return btoa(bin);
}
function base64ToUtf8(b64) {
	if (typeof Buffer !== 'undefined') return Buffer.from(b64, 'base64').toString('utf8');
	const bin = atob(b64);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return new TextDecoder().decode(bytes);
}

export function encodeBase64Json(obj) {
	return utf8ToBase64(JSON.stringify(obj));
}

/** Decode a base64 JSON header. Returns null for anything malformed or oversized. */
export function decodeBase64Json(value) {
	if (typeof value !== 'string' || !value || value.length > MAX_HEADER_BYTES) return null;
	if (!/^[A-Za-z0-9+/=_-]+$/.test(value.trim())) return null;
	try {
		const parsed = JSON.parse(base64ToUtf8(value.trim()));
		return parsed && typeof parsed === 'object' ? parsed : null;
	} catch {
		return null;
	}
}

export class X402ProtocolError extends Error {
	constructor(code, message) {
		super(message);
		this.name = 'X402ProtocolError';
		this.code = code;
	}
}

/**
 * Read the PaymentRequired from a 402 (or an MCP-style 401) response.
 * The PAYMENT-REQUIRED header is canonical; a v2 JSON body is accepted as a
 * fallback. A v1 challenge (x402Version 1, X-PAYMENT era) is refused.
 *
 * @param {{ status: number, getHeader: (name: string) => string | null, body?: unknown }} res
 */
export function parsePaymentRequired({ status, getHeader, body }) {
	const header = getHeader(HEADER_PAYMENT_REQUIRED);
	let pr = header ? decodeBase64Json(header) : null;
	if (header && !pr) throw new X402ProtocolError('invalid_payment_required', 'The seller sent a PAYMENT-REQUIRED header that is not valid base64 JSON.');
	if (!pr && body && typeof body === 'object' && Array.isArray(body.accepts)) pr = body;
	if (!pr) {
		throw new X402ProtocolError(
			'missing_payment_required',
			`The endpoint answered ${status} without a readable PAYMENT-REQUIRED header. If it is on another origin, it must send ` +
				'"Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE".',
		);
	}
	if (pr.x402Version !== X402_VERSION) {
		throw new X402ProtocolError('unsupported_x402_version', `The seller speaks x402 version ${pr.x402Version}; this modal pays x402 v2 only.`);
	}
	if (!Array.isArray(pr.accepts) || pr.accepts.length === 0) {
		throw new X402ProtocolError('invalid_payment_required', 'The 402 challenge lists no payment options.');
	}
	return pr;
}

/**
 * Check one `accepts` entry against what this modal can pay safely.
 * Returns `{ ok: true, network, asset }` or `{ ok: false, reason }`.
 *
 * @param {object} accept
 * @param {{ extraAssets?: object[], maxTimeoutSeconds?: number }} [opts]
 */
export function checkAccept(accept, opts = {}) {
	const no = (reason) => ({ ok: false, reason });
	if (!accept || typeof accept !== 'object') return no('not an object');
	if (accept.scheme !== 'exact') return no(`unsupported scheme ${String(accept.scheme).slice(0, 32)}`);
	const net = networkInfo(accept.network);
	if (!net) return no(`unsupported network ${String(accept.network).slice(0, 64)}`);
	if (typeof accept.amount !== 'string' || !ATOMIC.test(accept.amount)) return no('amount is not a positive atomic integer string');
	const asset = assetInfo(accept.network, accept.asset, opts.extraAssets);
	if (!asset) return no(`unknown asset ${String(accept.asset).slice(0, 64)} on ${net.name}`);
	const maxT = opts.maxTimeoutSeconds ?? MAX_TIMEOUT_SECONDS;
	const t = accept.maxTimeoutSeconds;
	if (!Number.isInteger(t) || t < 1 || t > maxT) return no(`maxTimeoutSeconds must be an integer from 1 to ${maxT}`);
	if (net.kind === 'evm') {
		if (typeof accept.payTo !== 'string' || !EVM_ADDRESS.test(accept.payTo) || EVM_ZERO.test(accept.payTo)) return no('payTo is not an EVM address');
		const method = accept.extra?.assetTransferMethod;
		if (method && method !== 'eip3009') return no(`asset transfer method ${String(method).slice(0, 32)} is not supported by this modal`);
		// The EIP-712 domain decides which contract state the signature binds to. A
		// wrong name makes every mainnet payment fail, and a seller-chosen domain must
		// never be signed blindly, so it has to equal the known on-chain value.
		if (!asset.name || !asset.version) return no('no known EIP-712 domain for this asset');
		if (accept.extra?.name !== asset.name || accept.extra?.version !== asset.version) {
			return no(`EIP-712 domain ${JSON.stringify(accept.extra?.name)}/${JSON.stringify(accept.extra?.version)} does not match ${asset.symbol} on ${net.name} ("${asset.name}"/"${asset.version}")`);
		}
	} else {
		if (typeof accept.payTo !== 'string' || !SOLANA_ADDRESS.test(accept.payTo)) return no('payTo is not a Solana address');
		if (typeof accept.extra?.feePayer !== 'string' || !SOLANA_ADDRESS.test(accept.extra.feePayer)) return no('extra.feePayer is missing');
		if (accept.extra.memo != null && (typeof accept.extra.memo !== 'string' || new TextEncoder().encode(accept.extra.memo).length > 256)) return no('extra.memo is invalid');
	}
	return { ok: true, network: net, asset };
}

/** Split a PaymentRequired's accepts into payable entries and refused ones (with reasons). */
export function payableAccepts(paymentRequired, opts = {}) {
	const usable = [];
	const refused = [];
	for (const accept of paymentRequired?.accepts || []) {
		const r = checkAccept(accept, opts);
		if (r.ok) usable.push({ accept, network: r.network, asset: r.asset });
		else refused.push({ accept, reason: r.reason });
	}
	return { usable, refused };
}

export function randomBytes(n) {
	const out = new Uint8Array(n);
	globalThis.crypto.getRandomValues(out);
	return out;
}
export function bytesToHex(bytes) {
	let s = '';
	for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
	return s;
}

export const TRANSFER_WITH_AUTHORIZATION_TYPES = Object.freeze({
	EIP712Domain: [
		{ name: 'name', type: 'string' },
		{ name: 'version', type: 'string' },
		{ name: 'chainId', type: 'uint256' },
		{ name: 'verifyingContract', type: 'address' },
	],
	TransferWithAuthorization: [
		{ name: 'from', type: 'address' },
		{ name: 'to', type: 'address' },
		{ name: 'value', type: 'uint256' },
		{ name: 'validAfter', type: 'uint256' },
		{ name: 'validBefore', type: 'uint256' },
		{ name: 'nonce', type: 'bytes32' },
	],
});

/**
 * Build the EIP-3009 TransferWithAuthorization typed data for an accept that
 * passed checkAccept. The domain comes from KNOWN_ASSETS (equal to extra by
 * then), the nonce is 32 fresh random bytes, and validBefore is
 * now + maxTimeoutSeconds (scheme_exact_evm §1).
 */
export function buildEvmAuthorization({ accept, from, nowSeconds = Math.floor(Date.now() / 1000), nonceBytes = randomBytes(32), extraAssets }) {
	const check = checkAccept(accept, { extraAssets });
	if (!check.ok || check.network.kind !== 'evm') throw new X402ProtocolError('unpayable_accept', `refusing to sign: ${check.reason || 'not an EVM entry'}`);
	if (typeof from !== 'string' || !EVM_ADDRESS.test(from)) throw new X402ProtocolError('invalid_payer', 'wallet returned an invalid address');
	if (!(nonceBytes instanceof Uint8Array) || nonceBytes.length !== 32) throw new X402ProtocolError('invalid_nonce', 'nonce must be 32 bytes');
	const authorization = {
		from,
		to: accept.payTo,
		value: accept.amount,
		validAfter: '0',
		validBefore: String(nowSeconds + accept.maxTimeoutSeconds),
		nonce: `0x${bytesToHex(nonceBytes)}`,
	};
	const typedData = {
		types: TRANSFER_WITH_AUTHORIZATION_TYPES,
		primaryType: 'TransferWithAuthorization',
		domain: { name: check.asset.name, version: check.asset.version, chainId: check.network.chainId, verifyingContract: accept.asset },
		message: authorization,
	};
	return { authorization, typedData };
}

/**
 * Assemble the v2 PaymentPayload. `accepted` is the exact entry from the
 * challenge (the seller matches it field by field) and `resource` is echoed
 * from the challenge, never rebuilt from the page.
 */
export function buildPaymentPayload({ paymentRequired, accept, payload, extensions }) {
	const out = { x402Version: X402_VERSION, accepted: accept, payload };
	if (paymentRequired?.resource) out.resource = paymentRequired.resource;
	if (extensions && Object.keys(extensions).length) out.extensions = extensions;
	return out;
}

export function encodePaymentSignatureHeader(paymentPayload) {
	return { [HEADER_PAYMENT_SIGNATURE]: encodeBase64Json(paymentPayload) };
}

/** Parse PAYMENT-RESPONSE. Returns null when absent or malformed. */
export function parseSettlementResponse(getHeader) {
	const raw = getHeader(HEADER_PAYMENT_RESPONSE);
	const obj = raw ? decodeBase64Json(raw) : null;
	if (!obj || typeof obj.success !== 'boolean') return null;
	const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : undefined);
	return {
		success: obj.success,
		transaction: str(obj.transaction),
		network: str(obj.network, 80),
		payer: str(obj.payer, 80),
		errorReason: str(obj.errorReason, 80),
		errorMessage: str(obj.errorMessage, 300),
	};
}

/**
 * Classify the seller's answer to a paid request.
 *  - settled:  2xx with a successful PAYMENT-RESPONSE.
 *  - unconfirmed: 2xx with no PAYMENT-RESPONSE (the seller sent content but no receipt).
 *  - pending:  settlement_pending with a transaction hash. The money may still
 *              move, so the buyer must NOT be asked to sign again.
 *  - rejected: any other failure (the seller says nothing settled).
 */
export function classifyPaidResponse({ status, settlement }) {
	if (settlement && !settlement.success && settlement.errorReason === 'settlement_pending') {
		return settlement.transaction ? 'pending' : 'rejected';
	}
	if (status >= 200 && status < 300) {
		if (settlement?.success) return 'settled';
		if (settlement && !settlement.success) return 'rejected';
		return 'unconfirmed';
	}
	return 'rejected';
}

const SOLANA_SIG = /^[1-9A-HJ-NP-Za-km-z]{64,100}$/;
const EVM_HASH = /^0x[0-9a-fA-F]{64}$/;
export function isTxId(tx) {
	return typeof tx === 'string' && (SOLANA_SIG.test(tx) || EVM_HASH.test(tx));
}

/** Explorer link for a transaction, only for known networks and well-formed ids. */
export function explorerUrl(network, tx) {
	const net = networkInfo(network);
	if (!net || !isTxId(tx)) return null;
	if (net.kind === 'svm' && !SOLANA_SIG.test(tx)) return null;
	if (net.kind === 'evm' && !EVM_HASH.test(tx)) return null;
	return `${net.explorer}${tx}${net.explorerSuffix || ''}`;
}

// ── Solana: check a server-built transaction before the wallet signs it ──────
//
// The Solana path asks a checkout backend to build the transfer (wallets only
// sign). The browser must not trust that backend: before asking the wallet,
// it decodes the transaction and requires exactly the x402 `exact` layout
// (scheme_exact_svm §2.1 and §3.1):
//   ComputeBudget limit + price, one TransferChecked of exactly `amount` of
//   `asset` from the buyer to the ATA of `payTo`, optional Memo(s);
//   the fee payer is `extra.feePayer` and appears in no instruction;
//   no address lookup tables; only the buyer and the fee payer sign.

const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const LIGHTHOUSE_PROGRAM = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
export const MAX_COMPUTE_UNITS = 400_000;
// 5 lamports per CU, the reference facilitator's static-path cap (§3.1).
export const MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS = 5_000_000n;

function readU64LE(bytes, offset) {
	let v = 0n;
	for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(bytes[offset + i]);
	return v;
}
function readU32LE(bytes, offset) {
	return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)) + bytes[offset + 3] * 0x1000000;
}

/**
 * Verify a serialized v0 transaction against an accept before signing.
 * `web3` is @solana/web3.js (1.x or 3.x): used for decoding and ATA derivation.
 * Rejects with X402ProtocolError on any mismatch; resolves to the decoded transaction.
 */
export async function verifySolanaPaymentTx(web3, txBytes, { accept, buyer, extraAssets }) {
	const fail = (msg) => {
		throw new X402ProtocolError('unsafe_transaction', `refusing to sign the checkout transaction: ${msg}`);
	};
	const check = checkAccept(accept, { extraAssets });
	if (!check.ok || check.network.kind !== 'svm') fail(check.reason || 'not a Solana entry');
	let tx;
	try {
		tx = web3.VersionedTransaction.deserialize(txBytes);
	} catch {
		fail('it does not decode as a versioned transaction');
	}
	const msg = tx.message;
	if (msg.version !== 0) fail('it is not a v0 transaction');
	if (msg.addressTableLookups?.length) fail('it uses address lookup tables');
	const keys = msg.staticAccountKeys.map((k) => k.toBase58());
	const feePayer = accept.extra.feePayer;
	if (keys[0] !== feePayer) fail(`the fee payer is ${keys[0]}, not the facilitator's ${feePayer}`);
	const required = msg.header.numRequiredSignatures;
	const signers = keys.slice(0, required);
	if (feePayer === buyer) fail('the buyer cannot be the fee payer');
	if (required !== 2 || !signers.includes(buyer)) fail('only the fee payer and the buyer may sign');

	let transfers = 0;
	let memos = 0;
	let memoMatched = false;
	for (const ix of msg.compiledInstructions) {
		const program = keys[ix.programIdIndex];
		const accounts = ix.accountKeyIndexes.map((i) => keys[i]);
		const data = ix.data;
		if (accounts.includes(feePayer)) fail('the fee payer is referenced by an instruction');
		if (program === COMPUTE_BUDGET_PROGRAM) {
			if (data[0] === 2 && data.length === 5) {
				if (readU32LE(data, 1) > MAX_COMPUTE_UNITS) fail('compute unit limit is too high');
			} else if (data[0] === 3 && data.length === 9) {
				if (readU64LE(data, 1) > MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS) fail('compute unit price is too high');
			} else fail('unexpected ComputeBudget instruction');
		} else if (program === TOKEN_PROGRAM || program === TOKEN_2022_PROGRAM) {
			// TransferChecked: [12, amount u64 LE, decimals u8]; accounts: source, mint, destination, authority.
			if (data[0] !== 12 || data.length !== 10 || accounts.length !== 4) fail('token instruction other than TransferChecked');
			const [source, mint, destination, authority] = accounts;
			if (mint !== accept.asset) fail('wrong mint');
			if (authority !== buyer) fail('the transfer authority is not the buyer');
			if (readU64LE(data, 1) !== BigInt(accept.amount)) fail('the amount differs from the price');
			if (data[9] !== check.asset.decimals) fail('wrong decimals');
			// findProgramAddress (async) exists in web3.js 1.x and 3.x.
			const ata = async (owner) =>
				(await web3.PublicKey.findProgramAddress(
					[new web3.PublicKey(owner).toBytes(), new web3.PublicKey(program).toBytes(), new web3.PublicKey(mint).toBytes()],
					new web3.PublicKey(ASSOCIATED_TOKEN_PROGRAM),
				))[0].toBase58();
			if (destination !== (await ata(accept.payTo))) fail("the destination is not payTo's token account");
			if (source !== (await ata(buyer))) fail("the source is not the buyer's token account");
			transfers++;
		} else if (program === MEMO_PROGRAM) {
			memos++;
			if (accept.extra.memo != null && new TextDecoder().decode(data) === accept.extra.memo) memoMatched = true;
		} else if (program === LIGHTHOUSE_PROGRAM) {
			// Wallet-injected assertions (Phantom/Solflare) are allowed by the spec.
		} else {
			fail(`unexpected program ${program}`);
		}
	}
	if (transfers !== 1) fail(`expected exactly one TransferChecked, found ${transfers}`);
	if (accept.extra.memo != null && (memos !== 1 || !memoMatched)) fail('the seller memo is missing');
	return tx;
}
