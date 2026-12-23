import { afterEach, expect, test, vi } from 'vitest';
import { getNoticeStyle, isWorthSaving } from '../agent/notices.js';
import type { ConversationTurn } from '../agent/types.js';
import { findTextToCopy, runCopyCommand } from './copy.js';

const turn = (userPrompt: string, agentResponse: string, isSystemNotice = false): ConversationTurn => ({
	id: userPrompt, userPrompt, agentResponse, timestamp: new Date(), isSystemNotice,
});
const history = [
	turn('write code', 'First:\n```js\nold()\n```\nThen:\n```python\nimport x\n\nx.run()\n```\nDone.'),
	turn('explain', 'Just words'),
	turn('hi', '⚠ Rate limit exceeded (429)', true),
	turn('/keys', 'Where your API keys are saved:\n- a\n- b', true),
	turn('/effort low', 'Reasoning effort set to "low".', true),
];

afterEach(() => vi.unstubAllEnvs());

test('copy finds the last answer, code block and prompt, and skips command replies', () => {
	expect(findTextToCopy(history, 'answer')).toBe('Just words');
	expect(findTextToCopy(history, 'code')).toBe('import x\n\nx.run()');
	expect(findTextToCopy(history, 'prompt')).toBe('hi');
	expect(findTextToCopy(history.slice(3), 'prompt')).toBeNull();
	expect(findTextToCopy([], 'code')).toBeNull();
});

test('over SSH the text goes to the terminal, not to the remote clipboard', () => {
	vi.stubEnv('SSH_CONNECTION', '1 2 3 4');
	let sent = '';
	expect(runCopyCommand([turn('x', 'Grüße 👋')], 'answer', (data) => { sent += data; })).toContain('Sent the last answer');
	expect(Buffer.from(/52;c;(.*)\u0007/.exec(sent)![1]!, 'base64').toString('utf8')).toBe('Grüße 👋');
});

test('command replies are told apart from errors and are not saved', () => {
	expect(history.map(getNoticeStyle)).toEqual([null, null, 'error', 'card', 'line']);
	expect(history.filter(isWorthSaving).map((t) => t.userPrompt)).toEqual(['write code', 'explain', 'hi']);
	expect(isWorthSaving(turn('/compact', 'Compacted 9 turns', true))).toBe(true);
	expect(getNoticeStyle(turn('/keys secure confirm', '⚠ Could not store a', true))).toBe('error');
});
