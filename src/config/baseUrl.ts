import { isIP } from 'node:net';

export type BaseUrlResult = { ok: true; url: string; note?: string } | { ok: false; error: string };

/** Loopback, private-network and *.local hosts, where plain http is acceptable. */
export function isLocalHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
	if (host === 'localhost' || host === 'host.docker.internal' || /\.(localhost|local|internal|lan)$/.test(host)) {
		return true;
	}
	if (isIP(host) === 4) {
		const [a = 0, b = 0] = host.split('.').map(Number);
		return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
	}
	return isIP(host) === 6 && (host === '::1' || /^f[cd]/.test(host));
}

/**
 * Validates a user-supplied base URL and fixes the common paste mistakes:
 * a full endpoint (…/chat/completions, …/messages) or, for Anthropic-format APIs,
 * a vendor URL without the version (…/anthropic), since Astra appends "/messages".
 */
export function normalizeBaseUrl(raw: string, adapter: string): BaseUrlResult {
	const input = raw.trim();
	if (input === '') return { ok: false, error: 'Base URL cannot be empty.' };
	let parsed: URL;
	try {
		parsed = new URL(input);
	} catch {
		return { ok: false, error: `"${input}" is not a valid URL. Example: https://api.example.com/v1` };
	}
	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
		return { ok: false, error: 'Base URL must start with https:// (or http:// for a local server).' };
	}
	if (parsed.protocol === 'http:' && !isLocalHost(parsed.hostname)) {
		return {
			ok: false,
			error: 'Use https:// for remote hosts. Plain http:// would send your API key unencrypted, so it is allowed only for local addresses.',
		};
	}
	if (parsed.username || parsed.password) {
		return { ok: false, error: 'Do not put credentials in the URL. Enter the key in the API key field.' };
	}
	if (parsed.search || parsed.hash) {
		return { ok: false, error: 'Base URL cannot contain a query string or #fragment.' };
	}
	const before = parsed.pathname.replace(/\/+$/, '');
	let path = before.replace(/\/(chat\/completions|completions|messages|responses|models)$/i, '');
	if (adapter === 'anthropic' && !/\/v\d+[a-z0-9]*$/i.test(path)) path += '/v1';
	const url = `${parsed.origin}${path}`;
	return { ok: true, url, ...(path !== before ? { note: `Using ${url}` } : {}) };
}

export function slugifyProviderId(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40);
}
