import { z } from 'zod';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { spawn } from 'node:child_process';
import { PACKAGE_META } from '../meta.js';

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3_000;
const DEFAULT_CACHE_FILE = join(homedir(), '.astra', 'update-check.json');

const UpdateCacheSchema = z.object({
	checkedAt: z.string(),
	latestVersion: z.string(),
});

const NpmLatestSchema = z.object({
	version: z.string(),
});

export type UpdateCheckResult =
	| { status: 'update-available'; currentVersion: string; latestVersion: string }
	| { status: 'up-to-date'; currentVersion: string; latestVersion: string }
	| { status: 'unavailable'; currentVersion: string; reason: string };

export type PackageManager = 'npm' | 'pnpm' | 'bun';

/**
 * Compares two semver strings (`major.minor.patch[-prerelease]`).
 * Returns -1 if a < b, 0 if a === b, 1 if a > b.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
	const parse = (v: string) => {
		const cleaned = v.trim().replace(/^v/, '');
		const [core = '', pre = ''] = cleaned.split('-', 2);
		const nums = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
		return {
			major: nums[0] ?? 0,
			minor: nums[1] ?? 0,
			patch: nums[2] ?? 0,
			pre,
		};
	};

	const pa = parse(a);
	const pb = parse(b);

	for (const key of ['major', 'minor', 'patch'] as const) {
		if (pa[key] < pb[key]) return -1;
		if (pa[key] > pb[key]) return 1;
	}

	// Stable release is newer than prerelease of same core version
	if (pa.pre === '' && pb.pre !== '') return 1;
	if (pa.pre !== '' && pb.pre === '') return -1;
	if (pa.pre < pb.pre) return -1;
	if (pa.pre > pb.pre) return 1;
	return 0;
}

function readCache(cacheFile: string): { latestVersion: string; ageMs: number } | null {
	try {
		const raw = readFileSync(cacheFile, 'utf-8');
		const parsed = UpdateCacheSchema.parse(JSON.parse(raw));
		const ageMs = Date.now() - new Date(parsed.checkedAt).getTime();
		return { latestVersion: parsed.latestVersion, ageMs };
	} catch {
		return null;
	}
}

function writeCache(cacheFile: string, latestVersion: string): void {
	try {
		mkdirSync(dirname(cacheFile), { recursive: true });
		writeFileSync(
			cacheFile,
			JSON.stringify({ checkedAt: new Date().toISOString(), latestVersion }, null, 2),
			'utf-8',
		);
	} catch {
		// Never fail startup because cache couldn't be written
	}
}

export interface CheckUpdateOptions {
	packageName?: string;
	currentVersion?: string;
	cacheFile?: string;
	force?: boolean;
}

export async function checkForUpdate(
	options: CheckUpdateOptions = {},
): Promise<UpdateCheckResult> {
	const packageName = options.packageName ?? PACKAGE_META.name;
	const currentVersion = options.currentVersion ?? PACKAGE_META.version;
	const cacheFile = options.cacheFile ?? DEFAULT_CACHE_FILE;

	if (!options.force) {
		const cached = readCache(cacheFile);
		if (cached !== null && cached.ageMs < CACHE_TTL_MS) {
			return compareSemver(currentVersion, cached.latestVersion) < 0
				? { status: 'update-available', currentVersion, latestVersion: cached.latestVersion }
				: { status: 'up-to-date', currentVersion, latestVersion: cached.latestVersion };
		}
	}

	const url = `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`;
	try {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			headers: { Accept: 'application/json' },
		});
		if (response.status === 404) {
			return {
				status: 'unavailable',
				currentVersion,
				reason: `Package "${packageName}" is not published on npm yet.`,
			};
		}
		if (!response.ok) {
			return {
				status: 'unavailable',
				currentVersion,
				reason: `npm registry returned HTTP ${response.status}.`,
			};
		}

		const parsed = NpmLatestSchema.safeParse(await response.json());
		if (!parsed.success) {
			return {
				status: 'unavailable',
				currentVersion,
				reason: 'Unexpected response from npm registry.',
			};
		}

		const latestVersion = parsed.data.version;
		writeCache(cacheFile, latestVersion);

		return compareSemver(currentVersion, latestVersion) < 0
			? { status: 'update-available', currentVersion, latestVersion }
			: { status: 'up-to-date', currentVersion, latestVersion };
	} catch {
		return {
			status: 'unavailable',
			currentVersion,
			reason: 'Could not reach npm registry (offline or timed out).',
		};
	}
}

export function detectPackageManager(scriptPath: string = process.argv[1] ?? ''): PackageManager {
	const lower = scriptPath.toLowerCase();
	if (lower.includes('pnpm')) return 'pnpm';
	if (lower.includes('.bun') || lower.includes('\\bun\\') || lower.includes('/bun/')) return 'bun';
	return 'npm';
}

export function isLocalDevCheckout(scriptPath: string = process.argv[1] ?? ''): boolean {
	if (!scriptPath) return false;
	const normalized = scriptPath.replace(/\\/g, '/');
	if (normalized.includes('/node_modules/')) return false;
	const projectRoot = join(dirname(scriptPath), '..');
	return existsSync(join(projectRoot, '.git'));
}

export function getInstallCommand(
	pm: PackageManager,
	packageName: string,
	targetVersion: string = 'latest',
): {
	bin: string;
	args: string[];
	display: string;
} {
	const spec = `${packageName}@${targetVersion}`;
	switch (pm) {
		case 'pnpm':
			return { bin: 'pnpm', args: ['add', '-g', spec], display: `pnpm add -g ${spec}` };
		case 'bun':
			return { bin: 'bun', args: ['add', '-g', spec], display: `bun add -g ${spec}` };
		case 'npm':
			return { bin: 'npm', args: ['install', '-g', spec], display: `npm install -g ${spec}` };
	}
}

export function getUninstallCommand(
	pm: PackageManager,
	packageName: string,
): {
	bin: string;
	args: string[];
	display: string;
} {
	switch (pm) {
		case 'pnpm':
			return { bin: 'pnpm', args: ['remove', '-g', packageName], display: `pnpm remove -g ${packageName}` };
		case 'bun':
			return { bin: 'bun', args: ['remove', '-g', packageName], display: `bun remove -g ${packageName}` };
		case 'npm':
			return { bin: 'npm', args: ['uninstall', '-g', packageName], display: `npm uninstall -g ${packageName}` };
	}
}

/** Astra Live is a separate app that keeps its own files (live-config.json, live-sessions/, runtime/) here. */
const isAstraLiveFile = (name: string) => name.startsWith('live-') || name === 'runtime';

/**
 * Safely deletes Astra's local data directory (`~/.astra`), leaving Astra Live's files alone.
 * Refuses any directory whose basename is not `.astra` as a safety guard.
 */
export function purgeAstraDataDir(dataDir: string = join(homedir(), '.astra')): boolean {
	if (basename(dataDir) !== '.astra') {
		throw new Error(`Refusing to remove "${dataDir}" — expected a ".astra" directory.`);
	}
	if (!existsSync(dataDir)) {
		return false;
	}
	const names = readdirSync(dataDir);
	if (!names.some(isAstraLiveFile)) {
		rmSync(dataDir, { recursive: true, force: true });
		return true;
	}
	for (const name of names) {
		if (!isAstraLiveFile(name)) rmSync(join(dataDir, name), { recursive: true, force: true });
	}
	return true;
}

async function askYesNo(question: string): Promise<boolean> {
	if (!process.stdin.isTTY) return false;
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = await rl.question(question);
		const trimmed = answer.trim().toLowerCase();
		return trimmed === 'y' || trimmed === 'yes';
	} finally {
		rl.close();
	}
}

/**
 * CLI self-updater invoked via `astra update [--force]`.
 * Returns process exit code.
 */
export async function runSelfUpdate(options: { force?: boolean } = {}): Promise<number> {
	const packageName = PACKAGE_META.name;
	const currentVersion = PACKAGE_META.version;

	if (isLocalDevCheckout() && !options.force) {
		console.log(
			`Running from a local git checkout (${packageName} v${currentVersion}).\n` +
				`Update with: git pull && npm install && npm run build\n` +
				`(Or run "astra update --force" to install ${packageName}@latest globally.)`,
		);
		return 0;
	}

	console.log(`Checking npm for updates to ${packageName} (current: v${currentVersion})...`);
	const check = await checkForUpdate({ force: true });

	if (check.status === 'unavailable') {
		console.log(check.reason);
		return 1;
	}

	if (check.status === 'up-to-date' && !options.force) {
		console.log(`Already on the latest version (v${check.latestVersion}).`);
		return 0;
	}

	const pm = detectPackageManager();
	const cmd = getInstallCommand(pm, packageName, check.latestVersion);
	console.log(
		`Updating ${packageName}: v${currentVersion} → v${check.latestVersion}\nRunning: ${cmd.display}\n`,
	);

	return new Promise<number>((resolve) => {
		const child =
			process.platform === 'win32'
				? spawn(cmd.display, { stdio: 'inherit', shell: true })
				: spawn(cmd.bin, cmd.args, { stdio: 'inherit' });
		child.on('error', (err) => {
			console.error(`Failed to run "${cmd.display}": ${err.message}`);
			resolve(1);
		});
		child.on('close', (code) => {
			if (code === 0) {
				console.log(`\n✓ Updated ${packageName} to v${check.latestVersion}.`);
			}
			resolve(code ?? 1);
		});
	});
}

/**
 * CLI self-uninstaller invoked via `astra uninstall [--purge] [--yes] [--force]`.
 * Detects the active package manager (npm, pnpm, or bun), uninstalls the global package,
 * and optionally removes `~/.astra/` local data.
 */
export async function runSelfUninstall(
	options: { purge?: boolean; yes?: boolean; force?: boolean } = {},
): Promise<number> {
	const packageName = PACKAGE_META.name;
	const currentVersion = PACKAGE_META.version;
	const dataDir = join(homedir(), '.astra');

	if (isLocalDevCheckout() && !options.force) {
		console.log(
			`Running from a local git checkout (${packageName} v${currentVersion}).\n` +
				`Remove global link with: npm unlink -g ${packageName}\n` +
				`(Or run "astra uninstall --force" to run the global package manager uninstall.)`,
		);
		return 0;
	}

	const pm = detectPackageManager();
	const cmd = getUninstallCommand(pm, packageName);
	const hasDataDir = existsSync(dataDir);

	if (!options.yes) {
		const proceed = await askYesNo(
			`Uninstall ${packageName} v${currentVersion} using "${cmd.display}"? (y/N) `,
		);
		if (!proceed) {
			console.log('Uninstall cancelled.');
			return 0;
		}
	}

	let shouldPurge = Boolean(options.purge);
	if (!shouldPurge && hasDataDir && !options.yes) {
		shouldPurge = await askYesNo(
			`Also delete local data in ${dataDir} (config, credentials, sessions, skills)? (y/N) `,
		);
	}

	if (shouldPurge && hasDataDir) {
		try {
			purgeAstraDataDir(dataDir);
			console.log(
				existsSync(dataDir)
					? `✓ Removed Astra's data in ${dataDir}. Astra Live's own files were kept.`
					: `✓ Removed local data directory: ${dataDir}`,
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(`Warning: Could not remove ${dataDir}: ${msg}`);
		}
	}

	console.log(`Running: ${cmd.display}\n`);

	return new Promise<number>((resolve) => {
		const child =
			process.platform === 'win32'
				? spawn(cmd.display, { stdio: 'inherit', shell: true })
				: spawn(cmd.bin, cmd.args, { stdio: 'inherit' });
		child.on('error', (err) => {
			console.error(`Failed to run "${cmd.display}": ${err.message}`);
			resolve(1);
		});
		child.on('close', (code) => {
			if (code === 0) {
				console.log(`\n✓ Uninstalled ${packageName}.`);
				if (!shouldPurge && hasDataDir) {
					console.log(
						`Local config and sessions were kept at ${dataDir}.\n` +
							`Delete that folder manually if you want a full clean wipe.`,
					);
				}
			}
			resolve(code ?? 1);
		});
	});
}
