import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dispatch } from './index.js';
import { htmlToText, isPrivateIp, validatePublicUrl } from './webFetch.js';

describe('core tools', () => {
	let workdir: string;

	beforeEach(() => {
		workdir = mkdtempSync(join(tmpdir(), 'astra-tools-test-'));
		mkdirSync(join(workdir, 'src'), { recursive: true });
		mkdirSync(join(workdir, 'node_modules', 'pkg'), { recursive: true });
		writeFileSync(join(workdir, 'src', 'hello.ts'), 'export const greeting = "hello";\nexport const n = 1;\n', 'utf-8');
		writeFileSync(join(workdir, 'src', 'notes.md'), '# Notes\nAlpha Beta\nalpha gamma\n', 'utf-8');
		writeFileSync(join(workdir, 'node_modules', 'pkg', 'ignored.ts'), 'export const ignored = true;\n', 'utf-8');
		writeFileSync(join(workdir, 'src', 'binary.dat'), Buffer.from([0x89, 0x50, 0x00, 0x47]));
	});

	afterEach(() => {
		rmSync(workdir, { recursive: true, force: true });
	});

	test('read supports relative paths, offset, and limit', async () => {
		const res = await dispatch('read', { filePath: 'src/hello.ts', offset: 2, limit: 1 }, { cwd: workdir });
		expect(res).toContain('2\texport const n = 1;');
		expect(res).not.toContain('greeting');
	});

	test('glob finds matching files and ignores node_modules by default', async () => {
		const res = await dispatch('glob', { pattern: '**/*.ts' }, { cwd: workdir });
		expect(res).toBe('src/hello.ts');

		const withIgnored = await dispatch(
			'glob',
			{ pattern: '**/*.ts', includeIgnored: true },
			{ cwd: workdir },
		);
		expect(withIgnored).toContain('node_modules/pkg/ignored.ts');
	});

	test('grep searches text, supports caseInsensitive and glob filter, and skips binary files', async () => {
		const res = await dispatch(
			'grep',
			{ pattern: 'alpha', caseInsensitive: true, glob: '*.md' },
			{ cwd: workdir },
		);
		expect(res).toContain('src/notes.md:2: Alpha Beta');
		expect(res).toContain('src/notes.md:3: alpha gamma');
		expect(res).not.toContain('binary.dat');
	});

	test('write creates nested parent directories and writes content', async () => {
		const res = await dispatch(
			'write',
			{ filePath: 'nested/dir/new.txt', content: 'line1\nline2' },
			{ cwd: workdir },
		);
		expect(res).toContain('Wrote');
		expect(readFileSync(join(workdir, 'nested/dir/new.txt'), 'utf-8')).toBe('line1\nline2');
	});

	test('edit replaces unique match and guards against ambiguous matches', async () => {
		const ok = await dispatch(
			'edit',
			{ filePath: 'src/hello.ts', oldString: '"hello"', newString: '"world"' },
			{ cwd: workdir },
		);
		expect(ok).toContain('replaced 1 occurrence');
		expect(readFileSync(join(workdir, 'src/hello.ts'), 'utf-8')).toContain('"world"');

		writeFileSync(join(workdir, 'src', 'dup.txt'), 'foo\nfoo\n', 'utf-8');
		const ambiguous = await dispatch(
			'edit',
			{ filePath: 'src/dup.txt', oldString: 'foo', newString: 'bar' },
			{ cwd: workdir },
		);
		expect(ambiguous).toContain('matched 2 times');

		const all = await dispatch(
			'edit',
			{ filePath: 'src/dup.txt', oldString: 'foo', newString: 'bar', replaceAll: true },
			{ cwd: workdir },
		);
		expect(all).toContain('replaced 2 occurrences');
		expect(readFileSync(join(workdir, 'src/dup.txt'), 'utf-8')).toBe('bar\nbar\n');
	});

	test('bash executes commands and captures stdout and exit code', async () => {
		const res = await dispatch(
			'bash',
			{ command: 'node -e "console.log(2 + 2)"' },
			{ cwd: workdir },
		);
		expect(res).toContain('Exit code: 0');
		expect(res).toContain('4');
	});

	test('webFetch SSRF guards block localhost/private IPs and htmlToText strips markup', async () => {
		expect(isPrivateIp('127.0.0.1')).toBe(true);
		expect(isPrivateIp('192.168.1.10')).toBe(true);
		expect(isPrivateIp('10.0.0.5')).toBe(true);
		expect(isPrivateIp('169.254.169.254')).toBe(true);
		expect(isPrivateIp('::1')).toBe(true);
		expect(isPrivateIp('8.8.8.8')).toBe(false);

		await expect(validatePublicUrl('http://localhost:11434/v1')).rejects.toThrow(/Blocked/);
		await expect(validatePublicUrl('http://127.0.0.1/admin')).rejects.toThrow(/Blocked/);
		await expect(validatePublicUrl('file:///etc/passwd')).rejects.toThrow(/Blocked/);

		const cleaned = htmlToText('<html><head><style>body{}</style><script>alert(1)</script></head><body><h1>Hi</h1><p>Hello &amp; welcome</p></body></html>');
		expect(cleaned).toBe('Hi\nHello & welcome');
	});
});
