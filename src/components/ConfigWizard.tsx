import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import Spinner from 'ink-spinner';
import {
	fetchOpenAICompatibleModels,
	loadRegistry,
	type Registry,
} from '../config/registry.js';
import { getAvailableModels, loadConfig, saveConfig } from '../config/config.js';
import { createCredentialStore } from '../config/credentials/index.js';
import { BRAND } from '../theme/brand.js';
import { FormBox, type FormField } from './FormBox.js';

const CUSTOM_MODEL_VALUE = '__custom__';

interface ConfigWizardProps {
	onSaved?: (notice?: string) => void;
	onCancel?: () => void;
}

function saveSelection(providerId: string, model: string, saveAsCustom: boolean): void {
	const config = loadConfig();
	const existing = config.providers[providerId];
	const customModels = existing?.customModels ? [...existing.customModels] : [];
	if (saveAsCustom && model !== '' && !customModels.includes(model)) {
		customModels.push(model);
	}
	config.providers[providerId] = {
		authSelected: existing?.authSelected ?? 'apiKey',
		credentialStorage: existing?.credentialStorage ?? 'plain',
		selectedModel: model,
		...(customModels.length > 0 ? { customModels } : {}),
		extraAuthConfig: existing?.extraAuthConfig ?? {},
	};
	config.activeProvider = providerId;
	saveConfig(config);
}

/**
 * Unified single-screen provider, model, and API key configuration dialog.
 * All options are visible and editable together without restarting a multi-step tunnel.
 */
export function ConfigWizard({ onSaved, onCancel }: ConfigWizardProps) {
	const [loading, setLoading] = useState(true);
	const [registry, setRegistry] = useState<Registry | null>(null);
	const [providerId, setProviderId] = useState<string>('');
	const [modelsByProvider, setModelsByProvider] = useState<Record<string, string[]>>({});
	const [selectedModel, setSelectedModel] = useState<string>('');
	const [customModel, setCustomModel] = useState<string>('');
	const [keySource, setKeySource] = useState<'env' | 'stored' | 'keep'>('stored');
	const [apiKeyInput, setApiKeyInput] = useState<string>('');
	const [hasStoredKey, setHasStoredKey] = useState<boolean>(false);
	const [errorMsg, setErrorMsg] = useState<string | null>(null);

	const initProviderFields = async (reg: Registry, pid: string) => {
		const config = loadConfig();
		const prov = reg.providers[pid];
		const pc = config.providers[pid];
		if (!prov) return;

		let list = getAvailableModels(prov.models, pc);
		if (prov.sdkAdapter === 'openai-compatible' && prov.baseUrl && !prov.requiresApiKey) {
			const discovered = await fetchOpenAICompatibleModels(prov.baseUrl);
			list = [...new Set([...discovered, ...list])];
		}

		setModelsByProvider((prev) => ({ ...prev, [pid]: list }));

		const currentModel = pc?.selectedModel ?? list[0] ?? CUSTOM_MODEL_VALUE;
		if (list.includes(currentModel)) {
			setSelectedModel(currentModel);
			setCustomModel('');
		} else {
			setSelectedModel(CUSTOM_MODEL_VALUE);
			setCustomModel(currentModel === CUSTOM_MODEL_VALUE ? '' : currentModel);
		}

		const envPresent = prov.envVar !== '' && Boolean(process.env[prov.envVar]);
		const store = createCredentialStore('plain');
		const existingStored = (await store.get(pid)) !== null;
		setHasStoredKey(existingStored);
		setApiKeyInput('');

		if (envPresent) {
			setKeySource('env');
		} else if (existingStored) {
			setKeySource('keep');
		} else {
			setKeySource('stored');
		}
	};

	useEffect(() => {
		let active = true;
		async function load() {
			const reg = await loadRegistry();
			if (!active) return;
			const config = loadConfig();
			const providerIds = Object.keys(reg.providers);
			const initialProvider =
				config.activeProvider && reg.providers[config.activeProvider]
					? config.activeProvider
					: (providerIds[0] ?? 'openai');

			setRegistry(reg);
			setProviderId(initialProvider);
			await initProviderFields(reg, initialProvider);
			if (active) setLoading(false);
		}
		void load();
		return () => {
			active = false;
		};
	}, []);

	if (loading || registry === null) {
		return (
			<Box marginTop={1}>
				<Text color={BRAND.orangeBright}>
					<Spinner type="dots" /> Loading providers…
				</Text>
			</Box>
		);
	}

	const provider = registry.providers[providerId];
	const providerOptions = Object.entries(registry.providers).map(([id, info]) => ({
		label: info.name,
		value: id,
	}));

	const availableModels = modelsByProvider[providerId] ?? provider?.models ?? [];
	const modelOptions = [
		...availableModels.map((m) => ({ label: m, value: m })),
		{ label: '+ Enter custom model ID…', value: CUSTOM_MODEL_VALUE },
	];

	const envVar = provider?.envVar ?? '';
	const envPresent = envVar !== '' && Boolean(process.env[envVar]);

	const keySourceOptions = [
		...(envPresent ? [{ label: `Use env var (${envVar})`, value: 'env' }] : []),
		...(hasStoredKey ? [{ label: 'Keep existing stored key', value: 'keep' }] : []),
		{ label: 'Enter & save new API key', value: 'stored' },
	];

	const fields: FormField[] = [
		{
			id: 'provider',
			kind: 'select',
			label: 'Provider',
			value: providerId,
			options: providerOptions,
			onChange: (nextPid) => {
				setProviderId(nextPid);
				setErrorMsg(null);
				void initProviderFields(registry, nextPid);
			},
		},
		{
			id: 'model',
			kind: 'select',
			label: 'Model',
			value: selectedModel,
			options: modelOptions,
			onChange: (nextModel) => {
				setSelectedModel(nextModel);
				setErrorMsg(null);
			},
		},
		...(selectedModel === CUSTOM_MODEL_VALUE
			? ([
					{
						id: 'customModel',
						kind: 'text',
						label: 'Custom Model',
						value: customModel,
						placeholder: 'e.g. gpt-6.2-sol, gemini-4-neon, llama3.3',
						hint: 'Saved locally to ~/.astra/config.json — works with any provider model ID',
						onChange: setCustomModel,
					},
				] satisfies FormField[])
			: []),
		...(provider?.requiresApiKey
			? ([
					{
						id: 'keySource',
						kind: 'select',
						label: 'API Key Mode',
						value: keySource,
						options: keySourceOptions,
						onChange: (v) => {
							setKeySource(v as 'env' | 'stored' | 'keep');
							setErrorMsg(null);
						},
					},
					...(keySource === 'stored'
						? ([
								{
									id: 'apiKey',
									kind: 'text',
									label: 'API Key',
									value: apiKeyInput,
									mask: '*',
									placeholder: `paste ${provider.name} API key (hidden)`,
									hint: 'Saved with user-only permissions at ~/.astra/astra-cred.json',
									onChange: setApiKeyInput,
								},
							] satisfies FormField[])
						: []),
				] satisfies FormField[])
			: []),
	];

	const handleSubmit = async () => {
		const isCustom = selectedModel === CUSTOM_MODEL_VALUE;
		const finalModel = (isCustom ? customModel : selectedModel).trim();
		if (finalModel === '') {
			setErrorMsg('Please select a model or enter a custom model ID.');
			return;
		}

		if (provider?.requiresApiKey && keySource === 'stored') {
			const trimmedKey = apiKeyInput.trim();
			if (trimmedKey === '') {
				setErrorMsg(`Please enter an API key for ${provider.name} (or switch API Key Mode).`);
				return;
			}
			const store = createCredentialStore('plain');
			await store.set(providerId, trimmedKey);
		}

		saveSelection(providerId, finalModel, isCustom);
		setErrorMsg(null);
		onSaved?.(`Active model configured: "${providerId}/${finalModel}".`);
	};

	return (
		<FormBox
			title="Configure Provider & Model"
			subtitle="All settings in one place — switch providers with ←/→"
			fields={fields}
			submitLabel="Save Configuration"
			cancelLabel="Cancel"
			error={errorMsg}
			onSubmit={() => {
				void handleSubmit();
			}}
			onCancel={() => {
				onCancel?.();
			}}
		/>
	);
}
