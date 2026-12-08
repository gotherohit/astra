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
		expect(res.attachments).toEqual([]);
	});

	test('expandFileMentions handles images, PDFs, quoted paths with spaces, and rejects unsupported binaries', () => {
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
		const pdf = Buffer.from('%PDF-1.4\n%%EOF', 'utf-8');
		const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]);
		writeFileSync(join(workdir, 'chart.png'), png);
		writeFileSync(join(workdir, 'spec.pdf'), pdf);
		writeFileSync(join(workdir, 'sales report.csv'), 'q,rev\nQ1,42\n', 'utf-8');
		writeFileSync(join(workdir, 'bundle.zip'), zip);

		const res = expandFileMentions(
			'Analyze @chart.png @spec.pdf @"sales report.csv" and @bundle.zip',
			workdir,
		);
		expect(res.attachedFiles).toEqual(['chart.png', 'spec.pdf', 'sales report.csv']);
		expect(res.attachments).toHaveLength(2);
		expect(res.attachments[0]?.kind).toBe('image');
		expect(res.attachments[0]?.mediaType).toBe('image/png');
		expect(res.attachments[1]?.kind).toBe('pdf');
		expect(res.attachments[1]?.mediaType).toBe('application/pdf');
		expect(res.prompt).toContain('<file path="sales report.csv">');
		expect(res.prompt).toContain('Q1,42');
		expect(res.missingFiles.some((m) => m.includes('bundle.zip'))).toBe(true);
	});

	test('listWorkspaceFiles prioritizes top-level files via BFS and skips hidden/OS directories', () => {
		mkdirSync(join(workdir, '.cache', 'deep'), { recursive: true });
		mkdirSync(join(workdir, 'AppData', 'Local'), { recursive: true });
		for (let i = 0; i < 20; i++) {
			writeFileSync(join(workdir, '.cache', 'deep', `blob_${i}.txt`), 'x', 'utf-8');
			writeFileSync(join(workdir, 'AppData', 'Local', `tmp_${i}.txt`), 'x', 'utf-8');
		}
		writeFileSync(join(workdir, 'ML_Practice.ipynb'), '{"cells":[]}', 'utf-8');

		const files = listWorkspaceFiles(workdir, 10);
		expect(files).toContain('ML_Practice.ipynb');
		expect(files.some((f) => f.startsWith('.cache/'))).toBe(false);
		expect(files.some((f) => f.startsWith('AppData/'))).toBe(false);
	});
});
