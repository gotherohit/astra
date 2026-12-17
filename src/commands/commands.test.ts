import { describe, test, expect } from 'vitest';
import { filterSlashSuggestions, parseSlashCommand } from './index.js';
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
		expect(parseSlashCommand('/effort')).toEqual({ kind: 'effort' });
		expect(parseSlashCommand('/effort low')).toEqual({ kind: 'effort', level: 'low' });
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
		expect(parseSlashCommand('/status')).toEqual({ kind: 'status' });
		expect(parseSlashCommand('/usage')).toEqual({ kind: 'usage' });
		expect(parseSlashCommand('/permissions')).toEqual({ kind: 'permissions', reset: false });
		expect(parseSlashCommand('/permissions reset')).toEqual({ kind: 'permissions', reset: true });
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
