import { describe, test, expect, vi, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	compareSemver,
	checkForUpdate,
	detectPackageManager,
	getInstallCommand,
	getUninstallCommand,
	purgeAstraDataDir,
} from './index.js';

const TEST_CACHE = join(tmpdir(), 'astra-test-update-check.json');

afterEach(() => {
	vi.unstubAllGlobals();
	if (existsSync(TEST_CACHE)) rmSync(TEST_CACHE);
});

describe('updater', () => {
	test('compareSemver orders major, minor, patch, and prereleases accurately', () => {
		expect(compareSemver('0.1.0', '0.1.0')).toBe(0);
		expect(compareSemver('0.1.0', '0.2.0')).toBe(-1);
		expect(compareSemver('1.0.0', '0.9.9')).toBe(1);
		expect(compareSemver('0.2.0-beta.1', '0.2.0')).toBe(-1);
		expect(compareSemver('v0.1.2', '0.1.1')).toBe(1);
	});

	test('checkForUpdate detects newer version and caches result', async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ version: '0.2.0' }),
		});
		vi.stubGlobal('fetch', fetchMock);

		const first = await checkForUpdate({
			packageName: '@gotherohit/astra',
			currentVersion: '0.1.0',
			cacheFile: TEST_CACHE,
		});
		expect(first).toEqual({
			status: 'update-available',
			currentVersion: '0.1.0',
			latestVersion: '0.2.0',
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Second call within 24h uses cache without hitting network
		const second = await checkForUpdate({
			packageName: '@gotherohit/astra',
			currentVersion: '0.1.0',
			cacheFile: TEST_CACHE,
		});
		expect(second.status).toBe('update-available');
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test('checkForUpdate handles 404 (unpublished package) and offline gracefully', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue({ ok: false, status: 404 }),
		);
		const unpublished = await checkForUpdate({
			packageName: '@gotherohit/astra',
			currentVersion: '0.1.0',
			cacheFile: TEST_CACHE,
			force: true,
		});
		expect(unpublished.status).toBe('unavailable');
		if (unpublished.status === 'unavailable') {
			expect(unpublished.reason).toContain('not published');
		}

		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
		const offline = await checkForUpdate({
			packageName: '@gotherohit/astra',
			currentVersion: '0.1.0',
			cacheFile: TEST_CACHE,
			force: true,
		});
		expect(offline.status).toBe('unavailable');
	});

	test('detectPackageManager and getInstallCommand map npm, pnpm, and bun', () => {
		expect(detectPackageManager('/Users/me/.local/share/pnpm/global/astra')).toBe('pnpm');
		expect(detectPackageManager('C:\\Users\\me\\.bun\\bin\\astra')).toBe('bun');
		expect(detectPackageManager('C:\\Program Files\\nodejs\\node_modules\\astra')).toBe('npm');

		expect(getInstallCommand('npm', '@gotherohit/astra', '0.4.0').display).toBe(
			'npm install -g @gotherohit/astra@0.4.0',
		);
		expect(getInstallCommand('pnpm', '@gotherohit/astra', '0.4.0').display).toBe(
			'pnpm add -g @gotherohit/astra@0.4.0',
		);
		expect(getUninstallCommand('npm', '@gotherohit/astra').display).toBe(
			'npm uninstall -g @gotherohit/astra',
		);
		expect(getUninstallCommand('pnpm', '@gotherohit/astra').display).toBe(
			'pnpm remove -g @gotherohit/astra',
		);
		expect(getUninstallCommand('bun', '@gotherohit/astra').display).toBe(
			'bun remove -g @gotherohit/astra',
		);
	});

	test('purgeAstraDataDir removes a .astra folder and refuses any non-.astra path', () => {
		const sandbox = join(tmpdir(), `astra-purge-test-${process.pid}`);
		const fakeAstraDir = join(sandbox, '.astra');
		mkdirSync(fakeAstraDir, { recursive: true });
		writeFileSync(join(fakeAstraDir, 'config.json'), '{}', 'utf-8');

		expect(purgeAstraDataDir(fakeAstraDir)).toBe(true);
		expect(existsSync(fakeAstraDir)).toBe(false);
		expect(purgeAstraDataDir(fakeAstraDir)).toBe(false);

		expect(() => purgeAstraDataDir(sandbox)).toThrow(/Refusing to remove/);
		rmSync(sandbox, { recursive: true, force: true });
	});
});
