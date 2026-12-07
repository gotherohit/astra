import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	expandFileMentions,
	extractActiveAtQuery,
	filterFileMentions,
	listWorkspaceFiles,
} from './mentions.js';

describe('@file mentions', () => {
	let workdir: string;

	beforeEach(() => {
		workdir = mkdtempSync(join(tmpdir(), 'astra-mentions-test-'));
		mkdirSync(join(workdir, 'src'), { recursive: true });
		writeFileSync(join(workdir, 'src', 'App.tsx'), 'export const App = () => null;\n', 'utf-8');
		writeFileSync(join(workdir, 'package.json'), '{"name":"demo"}\n', 'utf-8');
	});

	afterEach(() => {
		rmSync(workdir, { recursive: true, force: true });
	});

	test('extractActiveAtQuery matches trailing @ tokens and ignores email addresses', () => {
		expect(extractActiveAtQuery('Explain @src/Ap')).toEqual({ query: 'src/Ap', startIndex: 8 });
		expect(extractActiveAtQuery('@')).toEqual({ query: '', startIndex: 0 });
		expect(extractActiveAtQuery('email me at user@example.com')).toBeNull();
	});

	test('listWorkspaceFiles and filterFileMentions return matching workspace files', () => {
		const files = listWorkspaceFiles(workdir);
		expect(files).toEqual(['package.json', 'src/App.tsx']);
		expect(filterFileMentions('app', files)).toEqual(['src/App.tsx']);
	});

	test('expandFileMentions injects workspace files and blocks paths outside workspace', () => {
		const res = expandFileMentions('Review @src/App.tsx and @../outside.txt', workdir);
		expect(res.attachedFiles).toEqual(['src/App.tsx']);
		expect(res.missingFiles).toContain('../outside.txt (outside workspace)');
		expect(res.prompt).toContain('<file path="src/App.tsx">');
		expect(res.prompt).toContain('export const App = () => null;');
	});
});
