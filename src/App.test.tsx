import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startMockProvider } from '../test/mockProvider.js';
import { loadConfig } from './config/config.js';
import { listSessions } from './storage/sessions.js';

/** Drives the real terminal UI with key presses and reads what it draws. */

const ESC = '\u001B';
const DOWN = `${ESC}[B`;
const RIGHT = `${ESC}[C`;
const ENTER = '\r';

class FakeStdin extends PassThrough {
	isTTY = true;
	setRawMode() { return this; }
	ref() { return this; }
	unref() { return this; }
}
class FakeStdout extends EventEmitter {
	columns = 110;
	rows = 60;
	all = '';
	last = '';
	write(chunk: string) {
		this.all += chunk;
		if (chunk.trim()) this.last = chunk;
		return true;
	}
}

const plain = (s: string) => s.replace(/\u001B\[[0-9;?]*[A-Za-z]/g, '');
// The real path, because that is what Astra gets: on macOS the temp folder is a link.
const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'astra-tui-')));
const previousCwd = process.cwd();
let mock: Awaited<ReturnType<typeof startMockProvider>>;
let stdin: FakeStdin;
let stdout: FakeStdout;
let app: ReturnType<typeof render>;

const press = async (...keys: string[]) => {
	for (const key of keys) {
		stdin.write(key);
		await new Promise((r) => setTimeout(r, 40));
	}
};
const waitFor = async (text: string, where: 'all' | 'last' = 'all') => {
	for (let i = 0; i < 160; i++) {
		if (plain(stdout[where]).includes(text)) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`"${text}" never appeared. Screen:\n${plain(stdout.last)}`);
};
const run = async (command: string) => {
	stdout.all = '';
	await press(command, ENTER);
};

beforeAll(async () => {
	writeFileSync(join(cwd, 'a.txt'), 'SECRET_MARKER');
	mkdirSync(join(cwd, '.astra'));
	writeFileSync(join(cwd, '.astra', 'hooks.json'), JSON.stringify({ postEdit: [{ match: '*', command: 'echo from-repo' }] }));
	process.chdir(cwd);
	mock = await startMockProvider((body, i) => {
		const last = JSON.stringify(body.messages.at(-1));
		if (last.includes('read it')) return { reasoning: 'R', toolCalls: [{ name: 'read', input: { filePath: 'a.txt' } }] };
		if (last.includes('run it')) return { toolCalls: [{ name: 'bash', input: { command: 'npm --version' } }] };
		if (last.includes('break')) return { error: { status: 401, message: 'bad key' } };
		return { text: `reply number ${i}` };
	});
	const { App } = await import('./App.js');
	stdin = new FakeStdin();
	stdout = new FakeStdout();
	app = render(<App />, { stdin: stdin as never, stdout: stdout as never, exitOnCtrlC: false, patchConsole: false });
});
afterAll(async () => {
	app.unmount();
	process.chdir(previousCwd);
	await mock.close();
});

test('asks before trusting a folder that can run commands', async () => {
	await waitFor('Do you trust this folder?');
	expect(plain(stdout.all)).toContain('echo from-repo');
	await press(DOWN, ENTER);
	await waitFor('Folder trusted.');
});

test('/provider adds an endpoint, then the picker offers its models', async () => {
	await run('/provider');
	await waitFor('Custom provider');
	await press('My Server', ENTER, `${mock.origin}/v1`, ENTER, ENTER, RIGHT, ENTER, ENTER, ENTER);
	await waitFor('Saved provider "my-server"');
	await waitFor('my-server/mock-2', 'last');
	await press(DOWN, ENTER);
	await waitFor('Switched to "my-server/mock-2"');
	expect(loadConfig()).toMatchObject({ activeProvider: 'my-server', providers: { 'my-server': { selectedModel: 'mock-2' } } });
});

test('a follow-up still has the file it read, and the session is saved with it', async () => {
	await run('read it');
	await waitFor('reply number 1');
	await run('and now?');
	await waitFor('reply number 2');
	expect(JSON.stringify(mock.chats().at(-1)!.body.messages)).toContain('SECRET_MARKER');
	expect(listSessions(cwd)[0]!.turnCount).toBe(2);
});

test('a command prompt shows what a session approval covers', async () => {
	await run('run it');
	await waitFor('Allow for this session: npm --version');
	await press(DOWN, ENTER);
	await waitFor('reply number 4');
	await run('/permissions');
	await waitFor('bash(npm --version');
});

test.each([
	['/help', '/sandbox'],
	['/status', 'Folder trust: trusted'],
	['/usage', 'Total tokens:'],
	['/sandbox', 'Sandbox:'],
	['/lsp', 'Language server checks: off'],
	['/ps', 'No background commands.'],
	['/keys', 'No API keys are saved yet'],
	['/keys secure', '0.1.0-beta.12'],
	['/provider list', 'my-server'],
	['/effort', 'Reasoning effort:'],
	['/trust', 'This folder is trusted'],
	['/model my-server/mock-1', 'Switched to "my-server/mock-1"'],
	['/nonsense', 'Unknown command'],
	['/compact', 'Compacted'],
])('%s', async (command, expected) => {
	await run(command);
	await waitFor(expected);
});

test('/model searches and Esc closes it', async () => {
	await run('/model');
	await waitFor('Search:');
	await press('mock-2');
	await waitFor('1 model ·', 'last');
	await press(ESC);
	await new Promise((r) => setTimeout(r, 200));
	expect(plain(stdout.last)).not.toContain('Search:');
});

test('an error is explained and the prompt comes back', async () => {
	await run('break');
	await waitFor('Authentication failed (401)');
	await run('/ps');
	await waitFor('No background commands.');
});
