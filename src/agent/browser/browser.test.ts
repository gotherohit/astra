import { describe, expect, it } from 'vitest';
import { formatSnapshot, validateBrowserUrl } from './BrowserSession.js';
import { browserTool } from '../tools/browser.js';
import { PermissionManager } from '../permissions.js';

describe('Browser Use — URL validation & formatting', () => {
	it('allows valid http/https URLs and normalizes bare domains', () => {
		expect(validateBrowserUrl('https://example.com/docs')).toEqual({
			ok: true,
			url: 'https://example.com/docs',
		});
		expect(validateBrowserUrl('http://localhost:3000/test')).toEqual({
			ok: true,
			url: 'http://localhost:3000/test',
		});
		expect(validateBrowserUrl('example.com')).toEqual({
			ok: true,
			url: 'https://example.com/',
		});
	});

	it('blocks dangerous protocols and cloud metadata endpoints', () => {
		expect(validateBrowserUrl('file:///etc/passwd').ok).toBe(false);
		expect(validateBrowserUrl('javascript:alert(1)').ok).toBe(false);
		expect(validateBrowserUrl('data:text/html,hi').ok).toBe(false);
		expect(validateBrowserUrl('http://169.254.169.254/latest/meta-data/').ok).toBe(false);
		expect(validateBrowserUrl('http://metadata.google.internal/').ok).toBe(false);
	});

	it('formats interactive snapshot concisely with element refs', () => {
		const out = formatSnapshot({
			url: 'https://example.com',
			title: 'Example',
			viewport: { width: 1280, height: 800 },
			elements: [
				{ ref: 'e1', tag: 'button', role: 'button', label: 'Sign in' },
				{ ref: 'e2', tag: 'input', role: 'input', label: 'Search', value: 'astra' },
			],
			textExcerpt: 'Welcome to Example',
		});
		expect(out).toContain('URL: https://example.com');
		expect(out).toContain('[e1] button "Sign in"');
		expect(out).toContain('[e2] input "Search" value="astra"');
		expect(out).toContain('Welcome to Example');
	});

	it('escalates browser evaluate to high-risk permission', () => {
		const pm = new PermissionManager();
		pm.allowForSession('browser');

		const navReq = pm.evaluate({
			toolName: 'browser',
			requiresPermission: true,
			readOnly: false,
			input: { action: 'navigate', url: 'https://example.com' },
			summary: browserTool.describeCall!({ action: 'navigate', url: 'https://example.com' }),
			cwd: process.cwd(),
		});
		expect(navReq).toBeNull();

		const evalReq = pm.evaluate({
			toolName: 'browser',
			requiresPermission: true,
			readOnly: false,
			input: { action: 'evaluate', expression: 'document.cookie' },
			summary: browserTool.describeCall!({ action: 'evaluate', expression: 'document.cookie' }),
			cwd: process.cwd(),
		});
		expect(evalReq?.risk).toBe('high');
	});
});
