import { describe, test, expect } from 'vitest';
import { formatAgentError } from './errors.js';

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
		expect(formatAgentError(err)).toContain('Connection refused');
		expect(formatAgentError(err)).toContain('Ollama');
	});
});
