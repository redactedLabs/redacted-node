// Vendored from ozone-next packages/ozone-client/src/response.ts (upstream SHA-256 bec0b8990051ae85b94916a1b9718e62f165470adb0a6eb32bfcff9fc3bf5392).
// Regenerate with scripts/vendor-ozone-client.mjs; do not edit here.
/**
 * Signed answers of Ozone's online API (`POST /api/v1/screen`). A relayer
 * node can store the signed body as evidence of what Ozone answered.
 */
import { DOMAIN_SCREEN_RESPONSE, parsePublicKey, verifyAttached, type SignatureBlock } from './crypto';
import type { Verdict } from './verdict';

export const SCREEN_RESPONSE_TYPE = 'ozone.screen.v1';

export interface ScreenResponseV1 {
	type: typeof SCREEN_RESPONSE_TYPE;
	/** Random id of this answer (not linked to the caller). */
	id: string;
	issuedAt: string;
	policy: { flagAt: string };
	snapshot: { version: number; builtAt: string; sha256: string } | null;
	results: Verdict[];
	signature?: SignatureBlock;
}

/**
 * Verifies a screen response against pinned API keys. Returns the verified
 * body, or null when the signature is missing, from an unknown key, or does
 * not match.
 */
export function verifyScreenResponse(body: unknown, trustedKeys: string[]): ScreenResponseV1 | null {
	if (!body || typeof body !== 'object') return null;
	const b = body as ScreenResponseV1;
	if (b.type !== SCREEN_RESPONSE_TYPE || !Array.isArray(b.results)) return null;
	const keys = trustedKeys.map(parsePublicKey);
	return verifyAttached(DOMAIN_SCREEN_RESPONSE, body, keys) ? b : null;
}
