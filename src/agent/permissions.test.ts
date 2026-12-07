import { describe, test, expect, vi } from 'vitest';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { PermissionManager, isDangerousCommand } from './permissions.js';

describe('PermissionManager', () => {
	const workspace = resolve(tmpdir(), 'astra-perm-workspace');
	const insideFile = join(workspace, 'src', 'index.ts');
	const outsideFile = resolve(tmpdir(), 'outside-secret.txt');

	test('allows read-only tools inside workspace without prompting', async () => {
		const pm = new PermissionManager();
		const prompt = vi.fn();
		const res = await pm.authorize(
			{
				toolName: 'read',
				requiresPermission: false,
				readOnly: true,
				input: { filePath: insideFile },
				summary: insideFile,
				cwd: workspace,
			},
			prompt,
		);
		expect(res.allowed).toBe(true);
		expect(prompt).not.toHaveBeenCalled();
	});

	test('requires approval when reading outside workspace', async () => {
		const pm = new PermissionManager();
		const prompt = vi.fn().mockResolvedValue('deny');
		const res = await pm.authorize(
			{
				toolName: 'read',
				requiresPermission: false,
				readOnly: true,
				input: { filePath: outsideFile },
				summary: outsideFile,
				cwd: workspace,
			},
			prompt,
		);
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(res.allowed).toBe(false);
	});

	test('caches allow-session for normal mutating tools and resets cleanly', async () => {
		const pm = new PermissionManager();
		const prompt = vi.fn().mockResolvedValue('allow-session');

		const check = {
			toolName: 'edit',
			requiresPermission: true,
			readOnly: false,
			input: { filePath: insideFile },
			summary: insideFile,
			cwd: workspace,
		};

		expect((await pm.authorize(check, prompt)).allowed).toBe(true);
		expect((await pm.authorize(check, prompt)).allowed).toBe(true);
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(pm.getSessionAllowed()).toEqual(['edit']);

		pm.resetSession();
		expect(pm.getSessionAllowed()).toEqual([]);
		expect((await pm.authorize(check, prompt)).allowed).toBe(true);
		expect(prompt).toHaveBeenCalledTimes(2);
	});

	test('escalates dangerous bash commands to high risk even when bash is session-allowed', async () => {
		const pm = new PermissionManager();
		pm.allowForSession('bash');
		const prompt = vi.fn().mockResolvedValue('deny');

		expect(isDangerousCommand('rm -rf /')).toBe(true);
		expect(isDangerousCommand('git reset --hard HEAD~1')).toBe(true);
		expect(isDangerousCommand('npm test')).toBe(false);

		const res = await pm.authorize(
			{
				toolName: 'bash',
				requiresPermission: true,
				readOnly: false,
				input: { command: 'rm -rf /' },
				summary: 'rm -rf /',
				cwd: workspace,
			},
			prompt,
		);

		expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ risk: 'high' }));
		expect(res.allowed).toBe(false);
	});

	test('fails closed when permission is needed and no handler is provided', async () => {
		const pm = new PermissionManager();
		const res = await pm.authorize({
			toolName: 'write',
			requiresPermission: true,
			readOnly: false,
			input: { filePath: insideFile },
			summary: insideFile,
			cwd: workspace,
		});
		expect(res.allowed).toBe(false);
	});
});
