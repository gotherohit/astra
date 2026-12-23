import { describe, test, expect } from 'vitest';
import { COMMAND_CATALOG, filterSlashSuggestions, parseSlashCommand, textToContinue } from './index.js';
import type { SkillInfo } from '../skills/index.js';

describe('parseSlashCommand', () => {
	test('returns null for normal prompts', () => {
		expect(parseSlashCommand('hello world')).toBeNull();
	});

	test('parses built-in commands and arguments', () => {
		expect(parseSlashCommand('/help')).toEqual({ kind: 'help' });
		expect(parseSlashCommand('/config')).toEqual({ kind: 'config' });
		expect(parseSlashCommand('/model')).toEqual({ kind: 'model' });
		expect(parseSlashCommand('/model gpt-5.6-custom')).toEqual({
			kind: 'model',
			modelId: 'gpt-5.6-custom',
		});
		expect(parseSlashCommand('/effort')).toEqual({ kind: 'shared', name: 'effort', args: '' });
		expect(parseSlashCommand('/effort low')).toEqual({ kind: 'shared', name: 'effort', args: 'low' });
		expect(parseSlashCommand('/mcp')).toEqual({ kind: 'mcp' });
		expect(parseSlashCommand('/connectors')).toEqual({ kind: 'mcp' });
		expect(parseSlashCommand('/mcp list')).toEqual({ kind: 'mcp', action: 'list' });
		expect(parseSlashCommand('/mcp reload')).toEqual({ kind: 'mcp', action: 'reload' });
		expect(parseSlashCommand('/skills')).toEqual({ kind: 'skills', action: 'list' });
		expect(parseSlashCommand('/skills reload')).toEqual({ kind: 'skills', action: 'reload' });
		expect(parseSlashCommand('/skills create code-review')).toEqual({
			kind: 'skills',
			action: 'create',
			name: 'code-review',
		});
		expect(parseSlashCommand('/resume')).toEqual({ kind: 'resume' });
		expect(parseSlashCommand('/sessions')).toEqual({ kind: 'resume' });
		expect(parseSlashCommand('/new')).toEqual({ kind: 'new' });
		expect(parseSlashCommand('/clear')).toEqual({ kind: 'clear' });
		expect(parseSlashCommand('/compact')).toEqual({ kind: 'compact' });
		expect(parseSlashCommand('/compact focus on auth')).toEqual({
			kind: 'compact',
			focus: 'focus on auth',
		});
		expect(parseSlashCommand('/undo')).toEqual({ kind: 'undo' });
		expect(parseSlashCommand('/diff')).toEqual({ kind: 'diff' });
		expect(parseSlashCommand('/status')).toEqual({ kind: 'shared', name: 'status', args: '' });
		expect(parseSlashCommand('/usage')).toEqual({ kind: 'shared', name: 'usage', args: '' });
		expect(parseSlashCommand('/permissions')).toEqual({ kind: 'shared', name: 'permissions', args: '' });
		expect(parseSlashCommand('/permissions reset')).toEqual({ kind: 'shared', name: 'permissions', args: 'reset' });
		expect(parseSlashCommand('/provider')).toEqual({ kind: 'provider' });
		expect(parseSlashCommand('/provider remove acme')).toEqual({ kind: 'shared', name: 'provider', args: 'remove acme' });
		expect(parseSlashCommand('/plan')).toEqual({ kind: 'plan', action: 'toggle' });
		expect(parseSlashCommand('/plan on')).toEqual({ kind: 'plan', action: 'on' });
		expect(parseSlashCommand('/plan off')).toEqual({ kind: 'plan', action: 'off' });
		expect(parseSlashCommand('/plan approve')).toEqual({ kind: 'plan', action: 'approve' });
		expect(parseSlashCommand('/memory')).toEqual({ kind: 'memory', action: 'list' });
		expect(parseSlashCommand('/memory add db: Postgres')).toEqual({
			kind: 'memory',
			action: 'add',
			rest: 'db: Postgres',
		});
		expect(parseSlashCommand('/memory forget db')).toEqual({
			kind: 'memory',
			action: 'forget',
			rest: 'db',
		});
		expect(parseSlashCommand('/memory clear')).toEqual({ kind: 'memory', action: 'clear' });
		expect(parseSlashCommand('/export')).toEqual({ kind: 'export' });
		expect(parseSlashCommand('/update')).toEqual({ kind: 'update' });
		expect(parseSlashCommand('/exit')).toEqual({ kind: 'exit' });
		expect(parseSlashCommand('/unknown-cmd')).toEqual({
			kind: 'unknown',
			raw: '/unknown-cmd',
			args: '',
		});
		expect(parseSlashCommand('/code-review check auth.ts')).toEqual({
			kind: 'unknown',
			raw: '/code-review',
			args: 'check auth.ts',
		});
	});

	test('a typed command offers its options, and the command alone comes first', () => {
		const names = (input: string) => filterSlashSuggestions(input).map((s) => s.command);
		expect(names('/keys')).toEqual(['/keys', '/keys secure', '/keys plain']);
		expect(names('/keys ')).toEqual(['/keys', '/keys secure', '/keys plain']);
		expect(names('/keys s')).toEqual(['/keys secure']);
		expect(names('/ke')).toContain('/keys');
		for (const input of ['/keys secure confirm', '/keys x', '/help ', '/review this', 'hello']) {
			expect(names(input), input).toEqual([]);
		}
	});

	test('picking runs a finished command, and otherwise fills in the line', () => {
		const pick = (input: string, command: string) =>
			textToContinue(filterSlashSuggestions(input).find((s) => s.command === command)!, input);
		expect(pick('/ke', '/keys')).toBe('/keys ');
		expect(pick('/keys', '/keys')).toBeNull();
		expect(pick('/keys ', '/keys plain')).toBeNull();
		expect(pick('/ps ', '/ps stop')).toBe('/ps stop ');
		expect(pick('/memory c', '/memory clear')).toBe('/memory clear ');
		expect(pick('/he', '/help')).toBeNull();
	});

	test('every documented choice is offered in the menu', () => {
		for (const { command, usage, options } of COMMAND_CATALOG) {
			const words = /\[(.*)\]/.exec(usage)?.[1]?.split('|').map((w) => w.split(' ')[0]!) ?? [];
			for (const word of words.filter((w) => words.length > 1 && /^[a-z-]+$/.test(w) && w !== 'list')) {
				expect(options?.map((o) => o.value), `${command} ${word}`).toContain(word);
			}
		}
	});

	test('filterSlashSuggestions returns built-in commands and installed skills ranked by prefix', () => {
		const skills: SkillInfo[] = [
			{
				name: 'code-review',
				description: 'Review staged diffs',
				body: 'Run git diff',
				filePath: '/tmp/SKILL.md',
				scope: 'project',
			},
		];

		const all = filterSlashSuggestions('/', skills);
		expect(all.some((s) => s.command === '/config')).toBe(true);
		expect(all.some((s) => s.command === '/code-review' && s.kind === 'skill')).toBe(true);

		const co = filterSlashSuggestions('/co', skills);
		expect(co.map((s) => s.command)).toEqual(
			expect.arrayContaining(['/config', '/compact', '/code-review']),
		);
	});
});
