import { z } from 'zod';
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

//-----schema-----------------------------

// which auth method user picked
const AuthMethodSchema = z.enum(['apiKey', 'oauth', 'credentialsFile', 'adc']);

const CredentialStorageSchema = z.enum(['plain', 'keychain', 'encrypted']);

export type CredentialStorage = z.infer<typeof CredentialStorageSchema>;

export const ReasoningEffortSchema = z.enum(['auto', 'low', 'medium', 'high']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'medium';

export const VoiceSttProviderSchema = z.enum(['auto', 'openai', 'groq', 'gemini', 'browser']);
export const VoiceTtsProviderSchema = z.enum(['auto', 'openai', 'system', 'browser', 'off']);

export const VoiceConfigSchema = z.object({
	sttProvider: VoiceSttProviderSchema.default('auto'),
	ttsProvider: VoiceTtsProviderSchema.default('auto'),
	ttsVoice: z.string().default('alloy'),
	autoSpeak: z.boolean().default(true),
	handsFree: z.boolean().default(false),
	language: z.string().default('en'),
});

export type VoiceConfig = z.infer<typeof VoiceConfigSchema>;

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
	sttProvider: 'auto',
	ttsProvider: 'auto',
	ttsVoice: 'alloy',
	autoSpeak: true,
	handsFree: false,
	language: 'en',
};

// Provider facts live in registry. User choice for the provider for the moment live in config

const ProviderConfigSchema = z.object({
	
	authSelected: AuthMethodSchema,
	credentialStorage: CredentialStorageSchema,
	selectedModel: z.string(),
	customModels: z.array(z.string()).optional(),
	/** Overrides the provider's endpoint (company gateway, proxy, or regional host). */
	baseUrl: z.string().optional(),
	extraAuthConfig: z.record(z.string(), z.unknown()),
});

/** Wire format a custom endpoint speaks. */
export const CustomApiSchema = z.enum(['openai', 'openai-responses', 'anthropic']);
export type CustomApi = z.infer<typeof CustomApiSchema>;

const CustomModelSchema = z.object({
	id: z.string().min(1),
	name: z.string().optional(),
	context: z.number().positive().optional(),
	output: z.number().positive().optional(),
	in: z.number().nonnegative().optional(),
	out: z.number().nonnegative().optional(),
	reasoning: z.boolean().optional(),
});

export const CustomProviderSchema = z.object({
	name: z.string().min(1),
	baseUrl: z.string().min(1),
	api: CustomApiSchema.default('openai'),
	requiresApiKey: z.boolean().default(true),
	envVar: z.string().default(''),
	headers: z.record(z.string(), z.string()).optional(),
	models: z.array(CustomModelSchema).default([]),
});
export type CustomProvider = z.infer<typeof CustomProviderSchema>;

export const PermissionRuleSchema = z.object({
	tool: z.string().min(1),
	pattern: z.string().default('*'),
	effect: z.enum(['allow', 'ask', 'deny']),
});
export type PermissionRule = z.infer<typeof PermissionRuleSchema>;

export const SandboxModeSchema = z.enum(['off', 'workspace-write', 'read-only']);
export type SandboxMode = z.infer<typeof SandboxModeSchema>;

// now complete config schema

const AstraConfigSchema = z.object({

	version: z.string(),
	activeProvider: z.string().nullable(),
	reasoningEffort: ReasoningEffortSchema.optional(),
	voice: VoiceConfigSchema.optional(),
	providers: z.record(z.string(), ProviderConfigSchema),
	customProviders: z.record(z.string(), CustomProviderSchema).optional(),
	/** Most recently used models as "provider/model", newest first. */
	recentModels: z.array(z.string()).optional(),
	/** Permission rules, last match wins. */
	permissions: z.array(PermissionRuleSchema).optional(),
	sandbox: SandboxModeSchema.optional(),
	/** Where new API keys are saved: a private file, or the operating system's secure storage. */
	keyStorage: z.enum(['plain', 'keychain']).optional(),
	/** Path to the shell used by the bash tool. */
	shell: z.string().optional(),
	maxSteps: z.number().int().positive().max(1000).optional(),
});

// Derive TypeScript schema

export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;
export type AstraConfig = z.infer<typeof AstraConfigSchema>;

// Constant

const CONFIG_DIR = join(homedir(),'.astra');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');

// Defualt config, when nothing is configured

const DEFAULT_CONFIG: AstraConfig = {

	version: '1',
	activeProvider: null,
	providers: {},
} 

// Read Write config files

export function loadConfig(file: string = CONFIG_FILE): AstraConfig{
	// we have to handle what is config file is not there/broken/corrupt
	// we initially donot now what parsed data type can be as it can be something edited
	// so we use unknown type which forces us to do type narrowing before doing any operation on parsed object
	let parsed: unknown;
	// first we try to load the file if its is not in json format we we throw error and reset to defualt
	try {
	parsed = JSON.parse(readFileSync(file, 'utf-8'));
	} catch {
		return resetToDefault(file);
	}

	// now atleast we have json, but do we have valid schema. Remember here we need to do runtime schema validation
	// we are using safeParse because safeParse give discrimminated union with sucees key having boolean key
	// safeParse will not throw error if error in parsing occur like aprse rather it give result object and we
	// can use success key to branch. In this case since config can be of wrong shape with user edit it is good choice
	const result = AstraConfigSchema.safeParse(parsed);

	if (!result.success) {
		return resetToDefault(file);
	}
	
	// result.data contain data when parse is success, it also let typescript know the shape of it
	return result.data;
}

export function saveConfig(config: AstraConfig, file: string=CONFIG_FILE): void {

	mkdirSync(dirname(file), {recursive: true});
	// Write then rename, so a crash or a second Astra window never sees a half-written file.
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf-8');
	renameSync(tmp, file);
}

function resetToDefault(file: string): AstraConfig {
	// A typo in a hand-edited config must not destroy it: keep a copy to recover from.
	if (existsSync(file)) {
		try {
			copyFileSync(file, `${file}.invalid-${Date.now()}.bak`);
		} catch {
			// Best effort
		}
	}
	const fresh = structuredClone(DEFAULT_CONFIG);
	saveConfig(fresh, file);
	return fresh;
}

/**
 * Returns deduplicated list of models: curated registry models followed by any
 * user-added custom models saved in local config.
 */
export function getAvailableModels(
	registryModels: string[],
	providerConfig?: ProviderConfig,
): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const m of registryModels) {
		if (m !== '' && !seen.has(m)) {
			seen.add(m);
			result.push(m);
		}
	}
	for (const m of providerConfig?.customModels ?? []) {
		if (m !== '' && !seen.has(m)) {
			seen.add(m);
			result.push(m);
		}
	}
	return result;
}

/**
 * Switches the selected model for a configured provider and optionally records it
 * under `customModels` so user-added models persist across sessions without needing
 * an online registry update.
 */
export function setProviderModel(
	providerId: string,
	modelId: string,
	options: { saveAsCustom?: boolean; file?: string } = {},
): AstraConfig {
	const trimmed = modelId.trim();
	if (trimmed === '') {
		throw new Error('Model ID cannot be empty.');
	}
	const file = options.file ?? CONFIG_FILE;
	const config = loadConfig(file);
	const pc = config.providers[providerId];
	if (pc === undefined) {
		throw new Error(`Provider "${providerId}" is not configured. Run /config first.`);
	}
	pc.selectedModel = trimmed;
	if (options.saveAsCustom) {
		const existing = pc.customModels ?? [];
		if (!existing.includes(trimmed)) {
			pc.customModels = [...existing, trimmed];
		}
	}
	touchRecentModel(config, providerId, trimmed);
	saveConfig(config, file);
	return config;
}

const MAX_RECENT_MODELS = 8;

export function touchRecentModel(config: AstraConfig, providerId: string, modelId: string): void {
	const ref = `${providerId}/${modelId}`;
	config.recentModels = [ref, ...(config.recentModels ?? []).filter((r) => r !== ref)].slice(
		0,
		MAX_RECENT_MODELS,
	);
}

/** Makes `providerId/modelId` the active model, creating the provider entry if needed. */
export function activateModel(
	providerId: string,
	modelId: string,
	options: {
		saveAsCustom?: boolean;
		authSelected?: ProviderConfig['authSelected'];
		extraAuthConfig?: Record<string, unknown>;
		baseUrl?: string | null;
		file?: string;
	} = {},
): AstraConfig {
	const model = modelId.trim();
	if (model === '') throw new Error('Model ID cannot be empty.');
	const file = options.file ?? CONFIG_FILE;
	const config = loadConfig(file);
	const existing = config.providers[providerId];
	const customModels = [...(existing?.customModels ?? [])];
	if (options.saveAsCustom && !customModels.includes(model)) customModels.push(model);
	const baseUrl = options.baseUrl === undefined ? existing?.baseUrl : options.baseUrl || undefined;
	config.providers[providerId] = {
		authSelected: options.authSelected ?? existing?.authSelected ?? 'apiKey',
		credentialStorage: existing?.credentialStorage ?? config.keyStorage ?? 'plain',
		selectedModel: model,
		...(customModels.length > 0 ? { customModels } : {}),
		...(baseUrl ? { baseUrl } : {}),
		extraAuthConfig: options.extraAuthConfig ?? existing?.extraAuthConfig ?? {},
	};
	config.activeProvider = providerId;
	touchRecentModel(config, providerId, model);
	saveConfig(config, file);
	return config;
}

export function getReasoningEffort(config: AstraConfig = loadConfig()): ReasoningEffort {
	return config.reasoningEffort ?? DEFAULT_REASONING_EFFORT;
}

export function setReasoningEffort(
	effort: ReasoningEffort,
	file: string = CONFIG_FILE,
): AstraConfig {
	const config = loadConfig(file);
	config.reasoningEffort = effort;
	saveConfig(config, file);
	return config;
}

export function getVoiceConfig(config: AstraConfig = loadConfig()): VoiceConfig {
	return { ...DEFAULT_VOICE_CONFIG, ...(config.voice ?? {}) };
}

export function setVoiceConfig(
	patch: Partial<VoiceConfig>,
	file: string = CONFIG_FILE,
): VoiceConfig {
	const config = loadConfig(file);
	const merged = VoiceConfigSchema.parse({ ...DEFAULT_VOICE_CONFIG, ...(config.voice ?? {}), ...patch });
	config.voice = merged;
	saveConfig(config, file);
	return merged;
}
