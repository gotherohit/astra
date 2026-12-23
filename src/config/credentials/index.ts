import { getBundledRegistry, type Registry } from '../registry.js';
import type { AstraConfig, CredentialStorage } from '../config.js';
import { loadConfig, saveConfig } from '../config.js';
import { KeychainStore } from './keychain.js';
import { PlaintextStore } from './plaintext.js';

// A credentialStore is a abstraction over ANYWHERE an API key can live.
// credentialStore is of three types/backend for this Harness 1) Plain .json file 2) in OS credentials Manager 3) Password-encrypted file
// All these 3 store provide identical interface for other part of code base to interact.

export interface CredentialStore {
	get(providerId: string): Promise<string | null>;
	set(providerId: string, apiKey: string): Promise<void>;
	delete(providerId: string): Promise<void>;
	isAvailable(): Promise<boolean>;
}

export function createCredentialStore(kind: CredentialStorage): CredentialStore {
	switch (kind) {
		case 'plain':
			return new PlaintextStore();
		case 'keychain':
			return new KeychainStore();
		case 'encrypted':
			throw new Error(`Credential storage "${kind}" coming in later release`);
		default: {
			const _exhaustive: never = kind
			throw new Error(`Unknown Credential Storage ${String(_exhaustive)}`);
		}
	}
}

/** The store a provider's key lives in; new providers follow the user's /keys choice. */
export function getCredentialStore(providerId: string, config: AstraConfig = loadConfig()): CredentialStore {
	return createCredentialStore(getCredentialStorage(providerId, config));
}

export function getCredentialStorage(providerId: string, config: AstraConfig): CredentialStorage {
	return config.providers[providerId]?.credentialStorage ?? config.keyStorage ?? 'plain';
}

/**
 * Moves every saved key to `target` and makes it the default for new keys. All keys are
 * copied and read back first, then the settings switch over, and only then are the old
 * copies removed, so stopping at any point never loses a key.
 */
export async function moveCredentials(
	target: 'plain' | 'keychain',
): Promise<{ moved: string[]; failed: string[] }> {
	const store = createCredentialStore(target);
	if (!(await store.isAvailable())) {
		throw new Error('The operating system’s secure storage is not available on this machine.');
	}
	const config = loadConfig();
	const ids = new Set([
		...Object.keys(getBundledRegistry().providers),
		...Object.keys(config.providers),
		...Object.keys(config.customProviders ?? {}),
	]);
	const copied: { id: string; source: CredentialStore }[] = [];
	const failed: string[] = [];
	for (const id of ids) {
		const from = getCredentialStorage(id, config);
		if (from === target) continue;
		const source = createCredentialStore(from);
		const key = await source.get(id);
		if (key === null) continue;
		try {
			await store.set(id, key);
			if ((await store.get(id)) !== key) throw new Error('read-back mismatch');
			copied.push({ id, source });
		} catch {
			failed.push(id);
		}
	}
	if (failed.length > 0) {
		// All or nothing: one place for every key is easier to reason about than a mix.
		for (const { id } of copied) await store.delete(id);
		return { moved: [], failed };
	}
	for (const pc of Object.values(config.providers)) pc.credentialStorage = target;
	config.keyStorage = target;
	saveConfig(config);
	for (const { id, source } of copied) await source.delete(id);
	return { moved: copied.map((c) => c.id), failed };
}

//Resolve API key EnvVar base on registry -> configured backend -> null

export async function resolveApiKey(
	providerId: string,
	registry: Registry,
	config: AstraConfig,
	): Promise<string | null> {
	
		const info = registry.providers[providerId];
		if (info !== undefined && info.envVar !== '') {
			const fromEnv = process.env[info.envVar]
			if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
		}

		// fallback to whatever backend defined for this provider
		const pc = config.providers[providerId];
    		if (pc === undefined) return null;          // provider not configured at all
    		const store = getCredentialStore(providerId, config);
    		return store.get(providerId);

}

