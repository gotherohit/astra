import type { AgentOutput } from './types.js';

interface ApiErrorLike {
	statusCode?: number;
	url?: string;
	message?: string;
	responseBody?: string;
	lastError?: unknown;
	errors?: unknown[];
	code?: string;
	data?: {
		error?: {
			message?: string;
			code?: string | number;
			type?: string;
			status?: string;
		};
	};
	cause?: unknown;
}

/** A run that failed after doing real work; `partial` holds everything up to the failure. */
export class AgentRunError extends Error {
	constructor(
		override readonly cause: unknown,
		readonly partial: AgentOutput,
	) {
		super(cause instanceof Error ? cause.message : String(cause));
		this.name = 'AgentRunError';
	}
}

/**
 * Unwraps AI SDK RetryError (`lastError`) to inspect the underlying error.
 */
function unwrapError(err: unknown): ApiErrorLike {
	let current = (err instanceof AgentRunError ? err.cause : err) as ApiErrorLike;
	for (let depth = 0; depth < 4; depth++) {
		if (current && typeof current === 'object' && current.lastError !== undefined) {
			current = current.lastError as ApiErrorLike;
		} else {
			break;
		}
	}
	return current;
}

/**
 * Extracts a Node/network error code (e.g. ECONNREFUSED, ENOTFOUND) even when nested
 * inside `cause` or Node 22+ `AggregateError.errors`.
 */
function extractNetworkCode(err: unknown, depth: number = 0): string | null {
	if (depth > 5 || typeof err !== 'object' || err === null) return null;
	const e = err as ApiErrorLike;
	if (typeof e.code === 'string' && e.code !== '') {
		return e.code;
	}
	if (Array.isArray(e.errors)) {
		for (const inner of e.errors) {
			const code = extractNetworkCode(inner, depth + 1);
			if (code !== null) return code;
		}
	}
	if (e.cause !== undefined) {
		return extractNetworkCode(e.cause, depth + 1);
	}
	return null;
}

function extractApiMessage(err: ApiErrorLike): string | null {
	if (typeof err.data?.error?.message === 'string' && err.data.error.message.trim() !== '') {
		return err.data.error.message.trim();
	}
	if (typeof err.responseBody === 'string' && err.responseBody.trim() !== '') {
		try {
			const parsed = JSON.parse(err.responseBody) as {
				error?: { message?: string };
				message?: string;
			};
			if (typeof parsed.error?.message === 'string' && parsed.error.message.trim() !== '') {
				return parsed.error.message.trim();
			}
			if (typeof parsed.message === 'string' && parsed.message.trim() !== '') {
				return parsed.message.trim();
			}
		} catch {
			// responseBody wasn't JSON; fall through to err.message
		}
	}
	if (typeof err.message === 'string' && err.message.trim() !== '') {
		return err.message.trim();
	}
	return null;
}

/**
 * Converts AI SDK, HTTP, and network errors into concise, user-friendly terminal messages
 * without leaking raw stack traces, response headers, or cookies.
 */
export function formatAgentError(err: unknown): string {
	if (typeof err !== 'object' || err === null) {
		return String(err);
	}

	const e = unwrapError(err);
	const status = e.statusCode;
	const detail = extractApiMessage(e) ?? 'Unknown error occurred.';
	const errCode = String(e.data?.error?.code ?? e.data?.error?.type ?? '').toLowerCase();
	const errStatus = String(e.data?.error?.status ?? '').toLowerCase();

	if (status === 401) {
		const isVertex =
			(e.url ?? '').includes('aiplatform.googleapis.com') ||
			detail.toLowerCase().includes('vertex');
		return isVertex
			? `Authentication failed (401): ${detail}\nRe-run "gcloud auth application-default login" for Vertex AI.`
			: `Authentication failed (401): ${detail}\nUpdate your API key in Settings (/config).`;
	}
	if (status === 403) {
		return `Access denied (403): ${detail}`;
	}
	if (status === 404) {
		return `Model or endpoint not found (404): ${detail}\nRun /model or /config to switch models (or check GCP region/project for Vertex AI).`;
	}
	if (status === 429) {
		const isQuota =
			errCode.includes('quota') ||
			errCode.includes('credit') ||
			errStatus.includes('resource_exhausted') ||
			detail.toLowerCase().includes('credit') ||
			detail.toLowerCase().includes('quota') ||
			detail.toLowerCase().includes('billing');
		const firstLine = detail.split('\n')[0]?.trim() || detail;
		const concise = firstLine.length > 180 ? `${firstLine.slice(0, 177)}…` : firstLine;
		return isQuota
			? `Quota / billing error (429): ${concise}\nSwitch provider or model in Settings (/config).`
			: `Rate limit exceeded (429): ${concise}`;
	}
	if (typeof status === 'number') {
		return `Provider API error (${status}): ${detail}`;
	}

	const lowerDetail = detail.toLowerCase();
	if (
		lowerDetail.includes('could not load the default credentials') ||
		lowerDetail.includes('application default credentials') ||
		lowerDetail.includes('invalid_grant') ||
		lowerDetail.includes('invalid_rapt') ||
		lowerDetail.includes('reauth') ||
		lowerDetail.includes('unable to detect a project id')
	) {
		return (
			`Google ADC authentication failed: ${detail}\n` +
			`Run "gcloud auth application-default login" (or set GOOGLE_APPLICATION_CREDENTIALS), and check your GCP project in /config.`
		);
	}

	const netCode = extractNetworkCode(e);
	const target = e.url ? ` (${e.url})` : '';

	if (netCode === 'ECONNREFUSED' || detail.startsWith('Cannot connect to API')) {
		return (
			`Cannot connect to provider endpoint${target}${netCode ? ` [${netCode}]` : ''}.\n` +
			`If this is Ollama or another local or custom endpoint, check that it is running and its base URL is right (/provider) — or run /config to switch providers.`
		);
	}
	if (netCode === 'ENOTFOUND' || netCode === 'EAI_AGAIN') {
		return `Network error${target}: could not resolve provider host. Check your internet connection.`;
	}
	if (netCode === 'ETIMEDOUT' || netCode === 'UND_ERR_CONNECT_TIMEOUT') {
		return `Connection timed out${target}. Check your network or provider status.`;
	}

	return detail;
}

const UNSUPPORTED_OPTION_PATTERN =
	/\b(reasoning[_.\s-]?effort|thinking[_.\s-]?(config|level|budget|type|display)?|effort)\b/i;

/**
 * Returns true when a provider rejected our request with HTTP 400/422 specifically
 * because the selected model (e.g. a legacy custom model) does not support
 * reasoning/thinking/effort providerOptions.
 */
export function isUnsupportedProviderOptionError(err: unknown): boolean {
	if (typeof err !== 'object' || err === null) return false;
	const e = unwrapError(err);
	if (e.statusCode !== 400 && e.statusCode !== 422) return false;
	const detail = `${extractApiMessage(e) ?? ''} ${e.responseBody ?? ''}`;
	return UNSUPPORTED_OPTION_PATTERN.test(detail);
}

const CONTEXT_OVERFLOW_PATTERN =
	/context[_\s-]?(length|window|limit)|maximum context|prompt is too long|too many (input )?tokens|input (is )?too long|exceeds? (the )?(model'?s? )?(maximum|max)\b.*\btokens?|token count.*exceeds/i;

/** True when the provider refused the request because the conversation is too long for the model. */
export function isContextOverflowError(err: unknown): boolean {
	if (typeof err !== 'object' || err === null) return false;
	const e = unwrapError(err);
	if (e.statusCode !== 400 && e.statusCode !== 413 && e.statusCode !== 422) return false;
	return CONTEXT_OVERFLOW_PATTERN.test(`${extractApiMessage(e) ?? ''} ${e.responseBody ?? ''}`);
}
