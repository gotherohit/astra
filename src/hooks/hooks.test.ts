import { describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	formatHookResults,
	loadHooksConfig,
	matchHookPattern,
	runPostFileHooks,
} from './index.js';

describe('Post-Edit / Post-Write Hooks', () => {
	test('matchHookPattern matches wildcards, extensions, nested paths, and Windows separators', () => {
		expect(matchHookPattern('*', 'src/app.ts')).toBe(true);
		expect(matchHookPattern('*.ts', 'src/agent/AstraAgent.ts')).toBe(true);
		expect(matchHookPattern('*.ts', 'src/web/styles.css')).toBe(false);
		expect(matchHookPattern('src/*.tsx', 'src\\App.tsx')).toBe(true);
		expect(matchHookPattern('*.test.ts', 'src/hooks/hooks.test.ts')).toBe(true);
	});

	test('loadHooksConfig loads valid .astra/hooks.json and safely ignores malformed JSON', () => {
		const cwd = mkdtempSync(join(tmpdir(), 'astra-hooks-cfg-'));
		const missingGlobal = join(cwd, 'no-global-hooks.json');
		try {
			expect(loadHooksConfig(cwd, missingGlobal)).toEqual({});

			mkdirSync(join(cwd, '.astra'), { recursive: true });
			writeFileSync(join(cwd, '.astra', 'hooks.json'), '{bad json', 'utf-8');
			expect(loadHooksConfig(cwd, missingGlobal)).toEqual({});

			writeFileSync(
				join(cwd, '.astra', 'hooks.json'),
				JSON.stringify({
					postEdit: [{ match: '*.ts', command: 'echo ok' }],
				}),
				'utf-8',
			);
			// A repository's hooks stay off until the folder is trusted.
			expect(loadHooksConfig(cwd, missingGlobal, () => false)).toEqual({});
			const cfg = loadHooksConfig(cwd, missingGlobal, () => true);
			expect(cfg.postEdit).toHaveLength(1);
			expect(cfg.postEdit![0]!.match).toBe('*.ts');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test('runPostFileHooks executes matching rules with {file} and ASTRA_FILE and reports PASS/FAIL', async () => {
		const cwd = mkdtempSync(join(tmpdir(), 'astra-hooks-run-'));
		const missingGlobal = join(cwd, 'no-global-hooks.json');
		mkdirSync(join(cwd, '.astra'), { recursive: true });
		try {
			writeFileSync(
				join(cwd, '.astra', 'hooks.json'),
				JSON.stringify({
					postEdit: [
						{
							match: '*.ts',
							command: 'node -e "console.log(process.env.ASTRA_FILE)"',
						},
						{
							match: '*.ts',
							command: 'node -e "process.exit(1)"',
						},
						{
							match: '*.py',
							command: 'node -e "console.log(\'should-not-run\')"',
						},
					],
				}),
				'utf-8',
			);

			const results = await runPostFileHooks('postEdit', 'src/demo.ts', cwd, {
				globalFile: missingGlobal,
				isTrusted: () => true,
			});
			expect(results).toHaveLength(2);
			expect(results[0]!.ok).toBe(true);
			expect(results[0]!.output).toContain('src/demo.ts');
			expect(results[1]!.ok).toBe(false);

			const formatted = formatHookResults(results);
			expect(formatted).toContain('[PASS]');
			expect(formatted).toContain('[FAIL]');
			expect(formatHookResults([])).toBe('');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
