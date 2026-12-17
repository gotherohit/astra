import { describe, test, expect } from 'vitest';
import { formatAgentError, isUnsupportedProviderOptionError } from './errors.js';

describe('formatAgentError', () => {
	test('formats 429 credit/quota API error concisely without headers or stack trace', () => {
		const err = {
			statusCode: 429,
			message: 'You have no credits remaining.',
			data: {
				error: {
					type: 'insufficient_quota',
					code: 'credit_balance_exhausted',
					message: 'You have no credits remaining. Add credits to continue.',
				},
			},
		};
		const formatted = formatAgentError(err);
		expect(formatted).toContain('Quota / billing error (429)');
		expect(formatted).toContain('You have no credits remaining.');
		expect(formatted).toContain('/config');
	});

	test('formats 401 auth error and 404 model error with actionable hints', () => {
		expect(formatAgentError({ statusCode: 401, message: 'Invalid API key' })).toContain(
			'Authentication failed (401)',
		);
		expect(formatAgentError({ statusCode: 404, message: 'Model not found' })).toContain(
			'Run /model or /config',
		);
	});

	test('formats ECONNREFUSED cleanly for local providers like Ollama', () => {
		const err = new Error('fetch failed', { cause: { code: 'ECONNREFUSED' } });
		expect(formatAgentError(err)).toContain('Cannot connect to provider endpoint');
		expect(formatAgentError(err)).toContain('Ollama');
	});

	test('unwraps AI_RetryError and nested AggregateError to show root cause and URL', () => {
		const retryErr = {
			name: 'AI_RetryError',
			message: 'Failed after 3 attempts. Last error: Cannot connect to API:',
			lastError: {
				name: 'AI_APICallError',
				message: 'Cannot connect to API:',
				url: 'http://127.0.0.1:11434/v1/chat/completions',
				cause: {
					errors: [{ code: 'ECONNREFUSED' }],
				},
			},
		};
		const formatted = formatAgentError(retryErr);
		expect(formatted).toContain('http://127.0.0.1:11434/v1/chat/completions');
		expect(formatted).toContain('ECONNREFUSED');
		expect(formatted).toContain('/config');
	});

	test('formats Google ADC credential failure with gcloud login guidance', () => {
		const err = new Error(
			'Could not load the default credentials. Browse to https://cloud.google.com/docs/authentication/getting-started for more information.',
		);
		const formatted = formatAgentError(err);
		expect(formatted).toContain('Google ADC authentication failed');
		expect(formatted).toContain('gcloud auth application-default login');
	});

	test('handles Gemini numeric error.code (429 RESOURCE_EXHAUSTED) without crashing', () => {
		const geminiErr = {
			statusCode: 429,
			data: {
				error: {
					code: 429,
					message: 'You exceeded your current quota.',
					status: 'RESOURCE_EXHAUSTED',
				},
			},
		};
		const formatted = formatAgentError(geminiErr);
		expect(formatted).toContain('Quota / billing error (429)');
		expect(formatted).toContain('You exceeded your current quota.');
	});

	test('isUnsupportedProviderOptionError matches 400 reasoning/thinking rejections only', () => {
		expect(
			isUnsupportedProviderOptionError({
				statusCode: 400,
				message: "Unsupported parameter: 'reasoning.effort' is not supported with this model.",
			}),
		).toBe(true);
		expect(
			isUnsupportedProviderOptionError({
				statusCode: 400,
				message: 'thinking.type adaptive is not supported on claude-3-5-sonnet',
			}),
		).toBe(true);
		expect(
			isUnsupportedProviderOptionError({
				statusCode: 400,
				message: 'context length exceeded',
			}),
		).toBe(false);
		expect(
			isUnsupportedProviderOptionError({
				statusCode: 429,
				message: 'reasoning effort rate limit',
			}),
		).toBe(false);
	});
});
