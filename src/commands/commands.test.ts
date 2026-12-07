import { describe, test, expect } from 'vitest';
import { parseSlashCommand } from './index.js';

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
		expect(parseSlashCommand('/resume')).toEqual({ kind: 'resume' });
		expect(parseSlashCommand('/sessions')).toEqual({ kind: 'resume' });
		expect(parseSlashCommand('/new')).toEqual({ kind: 'new' });
		expect(parseSlashCommand('/clear')).toEqual({ kind: 'clear' });
		expect(parseSlashCommand('/compact')).toEqual({ kind: 'compact' });
		expect(parseSlashCommand('/compact focus on auth')).toEqual({
			kind: 'compact',
			focus: 'focus on auth',
		});
		expect(parseSlashCommand('/usage')).toEqual({ kind: 'usage' });
		expect(parseSlashCommand('/permissions')).toEqual({ kind: 'permissions', reset: false });
		expect(parseSlashCommand('/permissions reset')).toEqual({ kind: 'permissions', reset: true });
		expect(parseSlashCommand('/update')).toEqual({ kind: 'update' });
		expect(parseSlashCommand('/exit')).toEqual({ kind: 'exit' });
		expect(parseSlashCommand('/unknown-cmd')).toEqual({ kind: 'unknown', raw: '/unknown-cmd' });
	});
});
