import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import xterm from '@xterm/headless';
import { render } from 'ink';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { startMockProvider } from '../../test/mockProvider.js';
import { activateModel, saveConfig } from '../config/config.js';
import type { ConversationTurn } from '../agent/types.js';
import { ResponseView } from '../components/ResponseView.js';
import { saveCustomProvider } from '../config/customProviders.js';
import { createBottomPinnedStdout } from './bottomPinnedStdout.js';

/** Draws the real UI in a real terminal emulator and looks at the resulting screen. */

const ESC = '\u001B';
const PROMPT = 'Type a message, /';
const LONG_REPLY = Array.from({ length: 45 }, (_, i) => `reply line ${i + 1}`).join('\n\n');

class FakeStdin extends PassThrough {
	isTTY = true;
	setRawMode() { return this; }
	ref() { return this; }
	unref() { return this; }
}

class EmulatedStdout extends EventEmitter {
	isTTY = true;
	term;
	constructor(public columns: number, public rows: number) {
		super();
		this.term = new xterm.Terminal({ cols: columns, rows, scrollback: 5000, convertEol: true, allowProposedApi: true });
	}
	write(chunk: string) {
		this.term.write(chunk);
		return true;
	}
	resize(columns: number, rows: number) {
		this.term.resize(columns, rows);
		this.columns = columns;
		this.rows = rows;
		this.emit('resize');
	}
	private lines(from: number, to: number) {
		const buffer = this.term.buffer.active;
		return Array.from({ length: to - from }, (_, i) => buffer.getLine(from + i)?.translateToString(true) ?? '');
	}
	screen = () => this.lines(this.term.buffer.active.baseY, this.term.buffer.active.baseY + this.rows);
	everything = () => this.lines(0, this.term.buffer.active.length);
}

const CODE_REPLY = [
	'Here is the code:', '', '```python',
	...Array.from({ length: 45 }, (_, i) => (i % 9 === 0 ? `# comment ${i}` : `value_${i} = ${i}`)),
	'```', '', '**Alternative way**', '', '```bash', 'pip install transformers', '```', '', 'Closing words.',
].join('\n');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let stdin: FakeStdin;
let stdout: EmulatedStdout;
let app: ReturnType<typeof render>;
let mock: Awaited<ReturnType<typeof startMockProvider>>;
const originalCwd = process.cwd();

const press = async (...keys: string[]) => {
	for (const key of keys) {
		stdin.write(key);
		await sleep(40);
	}
};
const settle = async (text: string) => {
	for (let i = 0; i < 100 && !stdout.everything().join('\n').includes(text); i++) await sleep(50);
	expect(stdout.everything().join('\n')).toContain(text);
	await sleep(250);
};
/** The status bar is on the last row Ink uses; its cursor waits on the row below. */
const expectPromptAtBottom = () => {
	const screen = stdout.screen();
	const shown = `\n${screen.join('\n')}`;
	expect(screen.at(-2), shown).toContain('/help');
	expect(screen.slice(-8).join('\n'), shown).toContain(PROMPT);
	expect(screen.filter((l) => l.includes(PROMPT)), shown).toHaveLength(1);
};
const count = (text: string) => stdout.everything().filter((l) => l.trimEnd().endsWith(text)).length;

beforeEach(async () => {
	process.chdir(mkdtempSync(join(tmpdir(), 'astra-screen-')));
	mock = await startMockProvider((body) => {
		const last = JSON.stringify(body.messages.at(-1));
		if (last.includes('long')) return { text: LONG_REPLY };
		if (last.includes('stream')) return { text: CODE_REPLY, isSlow: true };
		if (last.includes('fail')) return { error: { status: 401, message: 'bad key' } };
		return { text: 'short answer' };
	});
	const saved = await saveCustomProvider({ name: 'screen', baseUrl: `${mock.origin}/v1`, api: 'openai', requiresApiKey: false });
	if (!saved.ok) throw new Error(saved.error);
	activateModel(saved.id, 'mock-1');
	stdin = new FakeStdin();
	stdout = new EmulatedStdout(110, 40);
	stdout.term.write('PS C:\\> node astra\r\n');
	const { App } = await import('../App.js');
	app = render(<App />, {
		stdin: stdin as never,
		stdout: createBottomPinnedStdout(stdout as never),
		exitOnCtrlC: false,
		patchConsole: false,
	});
	await settle(PROMPT);
});
afterEach(async () => {
	app.unmount();
	process.chdir(originalCwd);
	await mock.close();
	saveConfig({ version: '1', activeProvider: null, providers: {} });
});

test('stays at the bottom from the start and after short, long and failed replies', async () => {
	expectPromptAtBottom();
	await press('hello', '\r');
	await settle('short answer');
	expectPromptAtBottom();

	await press('long please', '\r');
	await settle('reply line 45');
	expectPromptAtBottom();
	// The answer ends right above the prompt, and every line was printed exactly once.
	expect(stdout.screen().slice(-14).join('\n')).toContain('reply line 45');
	for (let i = 1; i <= 45; i++) expect(count(`reply line ${i}`), `line ${i}`).toBe(1);

	await press('fail', '\r');
	await settle('Authentication failed');
	expectPromptAtBottom();
});

test('returns to the bottom after menus and pickers close', async () => {
	await press('long please', '\r');
	await settle('reply line 45');
	await press('/');
	await sleep(200);
	expect(stdout.screen().join('\n')).toContain('/config');
	await press('\u007F');
	await sleep(200);
	expectPromptAtBottom();

	await press('/model', '\r');
	await settle('Search:');
	await press(ESC);
	await sleep(300);
	expectPromptAtBottom();

	await press('hello', '\r');
	await settle('short answer');
	expectPromptAtBottom();
	for (let i = 1; i <= 45; i++) expect(count(`reply line ${i}`), `line ${i}`).toBe(1);
});

test('follows the bottom when the window is resized, and /clear starts clean', async () => {
	await press('hello', '\r');
	await settle('short answer');
	stdout.resize(110, 50);
	await sleep(200);
	expectPromptAtBottom();
	stdout.resize(110, 28);
	await sleep(200);
	expectPromptAtBottom();
	stdout.resize(130, 34);
	await sleep(200);
	expectPromptAtBottom();
	expect(count('short answer')).toBe(1);

	await press('/clear', '\r');
	await sleep(400);
	expectPromptAtBottom();
	expect(stdout.everything().join('\n')).not.toContain('short answer');
});

test('an answer is still printed when older turns were summarized away', async () => {
	const turn = (id: string): ConversationTurn => ({
		id, userPrompt: `question ${id}`, agentResponse: `answer ${id}`, timestamp: new Date(),
	});
	const out = new EmulatedStdout(100, 30);
	const view = (history: ConversationTurn[]) => (
		<ResponseView history={history} liveTurn={[]} activePrompt={null} sessionKey={0} />
	);
	const ui = render(view([turn('a'), turn('b')]), { stdout: out as never, patchConsole: false });
	ui.rerender(view([turn('c')]));
	await sleep(100);
	ui.unmount();
	const text = out.everything().join('\n');
	for (const id of ['a', 'b', 'c']) expect(text.split(`answer ${id}`)).toHaveLength(2);
});

test('while an answer streams it stays right under the previous message, with correct code blocks', async () => {
	await press('hello', '\r');
	await settle('short answer');
	await press('stream it', '\r');
	const frames: string[][] = [];
	for (let i = 0; i < 200; i++) {
		await sleep(25);
		const screen = stdout.screen();
		if (!screen.at(-2)?.includes('Esc: cancel')) break;
		frames.push(screen);
	}
	expect(frames.length).toBeGreaterThan(20);

	let sawClipped = false;
	for (const screen of frames) {
		const shown = `\n${screen.join('\n')}`;
		// The only free space is above the activity line, never above the question.
		const question = screen.findIndex((l) => l.includes('You: stream it'));
		if (question > 0) {
			expect(screen.slice(0, question).slice(-2).some((l) => l.trim() !== ''), shown).toBe(true);
		}
		expect(screen.filter((l) => l.includes('You: stream it')), shown).toHaveLength(1);
		// Python stays inside its box: a comment is never drawn as a heading.
		for (const line of screen.filter((l) => /value_\d+ =|# comment/.test(l))) expect(line, shown).toMatch(/│.*│\s*$/);
		expect(screen.join('\n'), shown).not.toMatch(/[^#] comment \d/);
		expect(screen.filter((l) => /│.*Alternative way.*│\s*$/.test(l)), shown).toHaveLength(0);
		if (screen.some((l) => l.includes('showing the latest lines'))) sawClipped = true;
	}
	expect(sawClipped).toBe(true);
	// Once clipped, the preview keeps its place instead of jumping up and down.
	const tops = frames.filter((s) => s.some((l) => l.includes('showing the latest'))).map((s) => s.findIndex((l) => l.includes('You: stream it')));
	expect(new Set(tops).size, tops.join(',')).toBeLessThanOrEqual(2);

	await settle('Closing words.');
	expectPromptAtBottom();
	for (let i = 1; i < 45; i++) if (i % 9 !== 0) expect(stdout.everything().filter((l) => l.includes(`value_${i} = `)), `value_${i}`).toHaveLength(1);
});

test('the line being typed does not move while menus open, filter and close', async () => {
	const rowOf = (text: string) => stdout.screen().findLastIndex((l) => l.startsWith(` ❯ ${text}`));
	const home = rowOf('Type a message');
	expect(home).toBeGreaterThan(0);
	const typed: [string, string][] = [['/', '/'], ['e', '/e'], ['x', '/ex'], ['\u007F', '/e'], ['\u007F', '/']];
	for (const [key, text] of typed) {
		await press(key);
		await sleep(150);
		expect(rowOf(text), `${text}\n${stdout.screen().join('\n')}`).toBe(home);
	}
	expect(stdout.screen().slice(0, home).join('\n')).toContain('navigate');
	await press('\u007F');
	await sleep(150);
	expect(rowOf('Type a message')).toBe(home);
	expectPromptAtBottom();
});

test('the up arrow walks past old slash commands, starting with this session', async () => {
	const { appendPromptHistory } = await import('../storage/promptHistory.js');
	const input = () => stdout.screen().findLast((l) => l.startsWith(' ❯ '))?.slice(3).trimEnd();
	const arrow = async (key: string) => {
		await press(`${ESC}[${key}`);
		await sleep(80);
		return input();
	};
	for (const old of ['from another session', '/model', '/skills', '/exit']) appendPromptHistory(old);
	await press('hello', '\r');
	await settle('short answer');

	expect([await arrow('A'), await arrow('A'), await arrow('A'), await arrow('A')]).toEqual([
		'hello', '/skills', '/model', 'from another session',
	]);
	expect(await arrow('B')).toBe('/model');
	expect(stdout.screen().join('\n')).not.toContain('navigate');
	// Editing the recalled command brings the menu back.
	await press('\u007F');
	await sleep(150);
	expect(stdout.screen().join('\n')).toContain('navigate');
});

test('/keys offers its choices, and picking one runs it', async () => {
	const screen = () => stdout.screen().join('\n');
	await press('/', 'k', 'e');
	await sleep(150);
	await press('\r');
	await sleep(200);
	expect(screen()).toMatch(/❯ \/keys +Show where each API key is saved/);
	expect(screen()).toMatch(/\/keys secure +Encrypt/);
	expect(screen()).toMatch(/\/keys plain +Keep/);
	await press(`${ESC}[B`);
	await sleep(100);
	expect(screen()).toMatch(/❯ \/keys secure/);
	await press('\r');
	await settle('To continue: /keys secure confirm');
	expectPromptAtBottom();
});

test('command replies look different from the conversation', async () => {
	await press('/effort low', '\r');
	await settle('Reasoning effort set to');
	expect(stdout.screen().join('\n')).toMatch(/• \/effort low Reasoning effort set to "low"/);
	await press('/usage', '\r');
	await settle('Session Token Usage');
	const screen = stdout.screen().join('\n');
	expect(screen).toMatch(/│ \/usage/);
	expect(screen).not.toContain('You:');
	expect(screen).not.toContain('System:');
	expectPromptAtBottom();
});
