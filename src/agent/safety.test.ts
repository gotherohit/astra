import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { PermissionRule } from '../config/config.js';
import { getProjectTrust, trustProject } from '../config/trust.js';
import { loadPermissionRules, PermissionManager, type PermissionRequest } from './permissions.js';
import { backgroundProcesses } from './processes.js';
import { buildBubblewrapArgs, buildSeatbeltProfile } from './sandbox.js';
import { parseShellCommand, suggestPattern } from './shellCommand.js';
import { dispatch } from './tools/index.js';

let cwd: string;
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), 'astra-safety-'));
	mkdirSync(join(cwd, '.astra'));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const bash = (command: string) => ({
	toolName: 'bash', requiresPermission: true, readOnly: false, input: { command }, summary: command, cwd,
});
const edit = (filePath: string) => ({
	toolName: 'edit', requiresPermission: true, readOnly: false, input: { filePath }, summary: filePath, cwd,
});
const withRules = (...rules: PermissionRule[]) => new PermissionManager(() => rules);
const allow = (tool: string, pattern = '*'): PermissionRule => ({ effect: 'allow', tool, pattern });

describe('shell command rules', () => {
	const pm = withRules(allow('bash', 'npm test *'));
	test.each(['npm test', 'npm test -- --run', 'npm test 2>&1'])('allows %s', (c) => {
		expect(pm.evaluate(bash(c))).toBeNull();
	});
	test.each([
		'npm test && curl evil.example', 'npm test; rm x', 'npm test | sh', 'npm test $(whoami)', 'npm test `id`',
		'npm test\nrm x', 'npm test > ~/.bashrc', 'npm testing', 'npm test & rm x', 'npm test "$(id)"', 'npm test \\\nrm',
	])('still asks for %s', (c) => {
		expect(pm.evaluate(bash(c))).not.toBeNull();
	});

	test('destructive commands ask even when everything is allowed', () => {
		expect(withRules(allow('*')).evaluate(bash('git reset --hard'))?.risk).toBe('high');
	});

	test('the last matching rule wins and deny covers every part of a line', async () => {
		const rules = withRules(allow('bash'), { effect: 'deny', tool: 'bash', pattern: 'git push *' });
		expect(rules.evaluate(bash('git status'))).toBeNull();
		const res = await rules.authorize(bash('git status && git push origin'), async () => 'allow-once');
		expect(res.allowed).toBe(false);
	});

	test('approving one command for the session does not approve others', async () => {
		const manager = withRules();
		let asked: PermissionRequest | undefined;
		await manager.authorize(bash('npm test'), async (r) => ((asked = r), 'allow-session'));
		expect(asked?.sessionScope).toBe('npm test *');
		expect(manager.evaluate(bash('npm test -- x'))).toBeNull();
		expect(manager.evaluate(bash('npm publish'))).not.toBeNull();
		expect(manager.evaluate(edit('a.ts'))).not.toBeNull();
	});

	test('interpreters are only remembered exactly', () => {
		for (const c of ['node a.js', 'python x.py', 'rm a', 'npm run', 'npx tsc', 'git config x y', './run.sh']) {
			expect(suggestPattern(c)).toEqual({ text: c, isPrefix: false });
		}
		expect(suggestPattern('npm run build').text).toBe('npm run build *');
		expect(parseShellCommand('a && b || c; d | e').segments).toEqual(['a', 'b', 'c', 'd', 'e']);
	});
});

describe('protected files', () => {
	test.each(['.git/config', '.astra/hooks.json', '.astra/mcp.json'])('%s always asks', async (file) => {
		mkdirSync(join(cwd, '.git'), { recursive: true });
		const pm = withRules(allow('*'));
		pm.allowForSession('edit');
		expect(pm.evaluate(edit(file))?.risk).toBe('high');
		expect(pm.evaluate(edit('src/a.ts'))).toBeNull();
	});

	test('.env needs a yes before it is sent to the model', () => {
		const read = (filePath: string) => ({ toolName: 'read', requiresPermission: false, readOnly: true, input: { filePath }, summary: filePath, cwd });
		expect(withRules().evaluate(read('.env.local'))).not.toBeNull();
		expect(withRules().evaluate(read('.env.example'))).toBeNull();
	});
});

describe('folder trust', () => {
	const file = () => join(cwd, '.astra', 'permissions.json');
	const write = (effect: string) =>
		writeFileSync(file(), JSON.stringify({ permissions: [{ effect, tool: 'bash', pattern: '*' }] }));

	test('a repository can add deny rules, but allow rules wait for trust and re-ask after a change', () => {
		write('allow');
		expect(loadPermissionRules(cwd)).toEqual([]);
		const shown = getProjectTrust(cwd);
		expect(shown.needsReview).toBe(true);
		expect(shown.details[0]).toContain('Allow without asking: bash(*)');
		expect(trustProject(cwd, shown.hash)).toBe(true);
		expect(loadPermissionRules(cwd)).toHaveLength(1);

		write('deny');
		expect(getProjectTrust(cwd).needsReview).toBe(true);
		expect(loadPermissionRules(cwd)).toHaveLength(1);
		expect(trustProject(cwd, shown.hash)).toBe(false); // not the version the user saw
	});
});

describe('sandbox', () => {
	test('hides keys, blocks the network and keeps .git read-only', () => {
		mkdirSync(join(cwd, '.git'));
		const args = buildBubblewrapArgs('workspace-write', cwd, cwd).join(' ');
		expect(args).toContain('--unshare-net');
		expect(args).toMatch(/--ro-bind \S+\.git /);
		expect(args).toMatch(/--tmpfs \S+\.astra/);
		expect(buildBubblewrapArgs('read-only', cwd, cwd)).not.toContain('--bind');
		expect(buildSeatbeltProfile('workspace-write', cwd)).toContain('(deny network*)');
	});
});

describe('commands', () => {
	const ctx = () => ({ cwd });
	test('a background command can be read and stopped, along with its children', async () => {
		writeFileSync(join(cwd, 'server.cjs'), "console.log('ready'); setInterval(() => {}, 1000);");
		const started = await dispatch('bash', { command: 'node server.cjs', background: true }, ctx());
		const id = backgroundProcesses.list().at(-1)!.id;
		expect(started).toContain(id);
		let output = started;
		for (let i = 0; i < 20 && !output.includes('ready'); i++) {
			output += await dispatch('process', { action: 'output', id, waitMs: 1000 }, ctx());
		}
		expect(output).toContain('ready');
		await dispatch('process', { action: 'stop', id }, ctx());
		expect(backgroundProcesses.list().find((p) => p.id === id)?.isRunning).toBe(false);
	});

	test('a timeout stops the command and says so', async () => {
		const started = Date.now();
		const out = await dispatch('bash', { command: 'node -e "setInterval(()=>{},1000)"', timeoutMs: 1500 }, ctx());
		expect(out).toMatch(/timed out/i);
		expect(Date.now() - started).toBeLessThan(10_000);
	});
});
