interface ApiErrorLike {
	statusCode?: number;
	message?: string;
	responseBody?: string;
	data?: {
		error?: {
			message?: string;
			code?: string;
			type?: string;
		};
	};
	cause?: unknown;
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

	const e = err as ApiErrorLike & { name?: string; code?: string };
	const status = e.statusCode;
	const detail = extractApiMessage(e) ?? 'Unknown error occurred.';
	const errCode = e.data?.error?.code ?? e.data?.error?.type ?? '';

	if (status === 401) {
		return `Authentication failed (401): ${detail}\nRun /config to update your API key.`;
	}
	if (status === 403) {
		return `Access denied (403): ${detail}`;
	}
	if (status === 404) {
		return `Model or endpoint not found (404): ${detail}\nRun /model or /config to switch models.`;
	}
	if (status === 429) {
		const isQuota =
			errCode.includes('quota') ||
			errCode.includes('credit') ||
			detail.toLowerCase().includes('credit') ||
			detail.toLowerCase().includes('quota') ||
			detail.toLowerCase().includes('billing');
		return isQuota
			? `Quota / billing error (429): ${detail}\nTip: Run /config to switch to another provider or local Ollama.`
			: `Rate limit exceeded (429): ${detail}`;
	}
	if (typeof status === 'number') {
		return `Provider API error (${status}): ${detail}`;
	}

	const causeCode =
		typeof e.cause === 'object' && e.cause !== null && 'code' in e.cause
			? String((e.cause as { code?: unknown }).code)
			: e.code ?? '';

	if (causeCode === 'ECONNREFUSED') {
		return `Connection refused: could not reach the provider endpoint. If using Ollama, make sure it is running.`;
	}
	if (causeCode === 'ENOTFOUND' || causeCode === 'EAI_AGAIN') {
		return `Network error: could not resolve provider host. Check your internet connection.`;
	}

	return detail;
}
