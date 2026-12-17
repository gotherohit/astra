import { describe, expect, it } from 'vitest';
import { escapeSendKeysText, toWindowsSendKeys } from './DesktopDriver.js';
import { PermissionManager } from '../permissions.js';

describe('Desktop Computer Use — key mapping & safety', () => {
	it('converts common shortcuts to Windows SendKeys syntax', () => {
		expect(toWindowsSendKeys('Ctrl+C')).toBe('^c');
		expect(toWindowsSendKeys('Alt+Tab')).toBe('%{TAB}');
		expect(toWindowsSendKeys('Enter')).toBe('{ENTER}');
		expect(toWindowsSendKeys('Escape')).toBe('{ESC}');
		expect(toWindowsSendKeys('Ctrl+Shift+S')).toBe('^+s');
	});

	it('escapes special SendKeys characters in typed text', () => {
		expect(escapeSendKeysText('a+b (100%)\nnext')).toBe('a{+}b {(}100{%}{)}{ENTER}next');
	});

	it('treats mutating desktop input actions as high risk even when session-allowed', () => {
		const pm = new PermissionManager();
		pm.allowForSession('computer');

		const shotReq = pm.evaluate({
			toolName: 'computer',
			requiresPermission: true,
			readOnly: false,
			input: { action: 'screenshot' },
			summary: 'capture desktop screenshot',
			cwd: process.cwd(),
		});
		expect(shotReq).toBeNull();

		const clickReq = pm.evaluate({
			toolName: 'computer',
			requiresPermission: true,
			readOnly: false,
			input: { action: 'click', x: 100, y: 200 },
			summary: 'click (100, 200)',
			cwd: process.cwd(),
		});
		expect(clickReq?.risk).toBe('high');

		const typeReq = pm.evaluate({
			toolName: 'computer',
			requiresPermission: true,
			readOnly: false,
			input: { action: 'type', text: 'hello' },
			summary: 'type "hello"',
			cwd: process.cwd(),
		});
		expect(typeReq?.risk).toBe('high');
	});
});
