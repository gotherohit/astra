import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CredentialStore } from './index.js';

/**
 * API keys protected by the operating system: DPAPI on Windows, Keychain on macOS,
 * and the Secret Service (GNOME Keyring / KWallet) on Linux.
 */

const SERVICE = 'astra-cli';
/** Windows only: DPAPI-encrypted values, readable by this Windows account alone. */
const DPAPI_FILE = join(homedir(), '.astra', 'secure-keys.json');

function run(file: string, args: string[], stdin = ''): Promise<{ ok: boolean; stdout: string }> {
	return new Promise((resolve) => {
		const child = execFile(
			file,
			args,
			{ timeout: 20_000, windowsHide: true, maxBuffer: 1024 * 1024 },
			(err, stdout) => resolve({ ok: err === null, stdout }),
		);
		child.stdin?.on('error', () => {}); // tool missing or exited early: reported through `ok`
		child.stdin?.end(stdin);
	});
}

/**
 * Converts several base64 values in one helper process, because starting PowerShell takes
 * about a second. Secrets travel over stdin, never on the command line where other
 * processes could see them. A value that cannot be converted comes back as null.
 */
async function dpapi(action: 'Protect' | 'Unprotect', values: string[]): Promise<Array<string | null>> {
	const script = [
		"$ErrorActionPreference='Stop'",
		'Add-Type -AssemblyName System.Security',
		"foreach($v in [Console]::In.ReadToEnd().Split(',')){ try { $b=[Convert]::FromBase64String($v.Trim()); " +
			`$r=[Security.Cryptography.ProtectedData]::${action}($b,$null,'CurrentUser'); ` +
			"[Console]::Out.WriteLine([Convert]::ToBase64String($r)) } catch { [Console]::Out.WriteLine('!') } }",
	].join('; ');
	const res = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], values.join(','));
	const lines = res.ok ? res.stdout.trim().split(/\r?\n/) : [];
	return values.map((_, i) => (lines[i] && lines[i] !== '!' ? lines[i]! : null));
}

function readDpapiFile(): Record<string, string> {
	try {
		return JSON.parse(readFileSync(DPAPI_FILE, 'utf-8')) as Record<string, string>;
	} catch {
		return {};
	}
}

function writeDpapiFile(data: Record<string, string>): void {
	mkdirSync(dirname(DPAPI_FILE), { recursive: true });
	const tmp = `${DPAPI_FILE}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
	renameSync(tmp, DPAPI_FILE);
}

/** Decrypting starts a helper process, so remember values for the life of this one. */
const cache = new Map<string, string | null>();
let dpapiLoad: Promise<void> | null = null;

async function loadAllFromDpapi(): Promise<void> {
	const entries = Object.entries(readDpapiFile()).filter(([id]) => !cache.has(id));
	if (entries.length === 0) return;
	const values = await dpapi('Unprotect', entries.map(([, blob]) => blob));
	entries.forEach(([id], i) => {
		const value = values[i];
		cache.set(id, value ? Buffer.from(value, 'base64').toString('utf-8') : null);
	});
}

export class KeychainStore implements CredentialStore {
	async get(providerId: string): Promise<string | null> {
		const cached = cache.get(providerId);
		if (cached !== undefined) return cached;
		const value = await this.read(providerId);
		cache.set(providerId, value);
		return value;
	}

	private async read(providerId: string): Promise<string | null> {
		if (process.platform === 'win32') {
			dpapiLoad ??= loadAllFromDpapi().finally(() => {
				dpapiLoad = null;
			});
			await dpapiLoad;
			return cache.get(providerId) ?? null;
		}
		const res =
			process.platform === 'darwin'
				? await run('security', ['find-generic-password', '-s', SERVICE, '-a', providerId, '-w'])
				: await run('secret-tool', ['lookup', 'service', SERVICE, 'account', providerId]);
		const value = res.stdout.replace(/\r?\n$/, '');
		return res.ok && value !== '' ? value : null;
	}

	async set(providerId: string, apiKey: string): Promise<void> {
		cache.delete(providerId);
		let ok = false;
		if (process.platform === 'win32') {
			const [blob] = await dpapi('Protect', [Buffer.from(apiKey, 'utf-8').toString('base64')]);
			ok = blob != null;
			if (blob) writeDpapiFile({ ...readDpapiFile(), [providerId]: blob });
		} else if (process.platform === 'darwin') {
			// `security -i` reads commands from stdin, which keeps the key out of the process list.
			if (/["\\\r\n]/.test(apiKey)) throw new Error('This key contains characters the macOS Keychain tool cannot take.');
			ok = (
				await run('security', ['-i'], `add-generic-password -U -s ${SERVICE} -a "${providerId}" -w "${apiKey}"\n`)
			).ok;
		} else {
			const label = `Astra: ${providerId}`;
			ok = (
				await run('secret-tool', ['store', '--label', label, 'service', SERVICE, 'account', providerId], apiKey)
			).ok;
		}
		if (!ok) throw new Error('The operating system’s secure storage is not available.');
	}

	async delete(providerId: string): Promise<void> {
		cache.delete(providerId);
		if (process.platform === 'win32') {
			const data = readDpapiFile();
			delete data[providerId];
			writeDpapiFile(data);
		} else if (process.platform === 'darwin') {
			await run('security', ['delete-generic-password', '-s', SERVICE, '-a', providerId]);
		} else {
			await run('secret-tool', ['clear', 'service', SERVICE, 'account', providerId]);
		}
	}

	async isAvailable(): Promise<boolean> {
		if (process.platform === 'win32') return (await dpapi('Protect', ['dGVzdA=='])).at(0) != null;
		if (process.platform === 'darwin') return (await run('security', ['list-keychains'])).ok;
		const probe = `probe-${process.pid}`;
		try {
			await this.set(probe, 'ok');
			const works = (await this.get(probe)) === 'ok';
			await this.delete(probe);
			return works;
		} catch {
			return false;
		}
	}
}
