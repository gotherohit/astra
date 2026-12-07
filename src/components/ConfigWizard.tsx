import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import SelectInput from 'ink-select-input';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import {
	fetchOpenAICompatibleModels,
	loadRegistry,
	type Registry,
} from '../config/registry.js';
import { getAvailableModels, loadConfig, saveConfig } from '../config/config.js';
import { createCredentialStore } from '../config/credentials/index.js';

const CUSTOM_MODEL_VALUE = '__custom__';

type WizardStep =
	| 'loading'
	| 'selectProvider'
	| 'loadingModels'
	| 'selectModel'
	| 'enterCustomModel'
	| 'keySource'
	| 'enterApiKey'
	| 'saved';

interface Item {
	label: string;
	value: string;
}

interface ConfigWizardProps {
	onSaved?: () => void;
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

async function persistProvider(
	providerId: string,
	model: string,
	apiKey: string | null,
	saveAsCustom: boolean,
): Promise<void> {
	saveSelection(providerId, model, saveAsCustom);
	if (apiKey !== null && apiKey !== '') {
		const store = createCredentialStore('plain');
		await store.set(providerId, apiKey);
	}
}

export function ConfigWizard({ onSaved }: ConfigWizardProps) {
	const [step, setStep] = useState<WizardStep>('loading');
	const [registry, setRegistry] = useState<Registry | null>(null);
	const [providerId, setProviderId] = useState<string>('');
	const [availableModels, setAvailableModels] = useState<string[]>([]);
	const [model, setModel] = useState<string>('');
	const [customModelInput, setCustomModelInput] = useState<string>('');
	const [isCustomModel, setIsCustomModel] = useState<boolean>(false);
	const [apiKey, setApiKey] = useState<string>('');

	useEffect(() => {
		async function load() {
			const reg = await loadRegistry();
			setRegistry(reg);
			setStep('selectProvider');
		}
		void load();
	}, []);

	const proceedAfterModel = (
		selectedProviderId: string,
		selectedModel: string,
		custom: boolean,
	) => {
		setModel(selectedModel);
		setIsCustomModel(custom);
		const provider = registry?.providers[selectedProviderId];
		if (!provider || !provider.requiresApiKey) {
			void persistProvider(selectedProviderId, selectedModel, null, custom).then(() => {
				onSaved?.();
				setStep('saved');
			});
			return;
		}
		const envPresent = provider.envVar !== '' && !!process.env[provider.envVar];
		setStep(envPresent ? 'keySource' : 'enterApiKey');
	};

	if (step === 'loading' || registry === null) {
		return (
			<Box marginTop={1}>
				<Text color="yellow">
					<Spinner type="dots" /> Loading providers...
				</Text>
			</Box>
		);
	}

	if (step === 'loadingModels') {
		return (
			<Box marginTop={1}>
				<Text color="yellow">
					<Spinner type="dots" /> Checking available models...
				</Text>
			</Box>
		);
	}

	if (step === 'selectProvider') {
		const items: Item[] = Object.entries(registry.providers).map(([id, info]) => ({
			label: info.name,
			value: id,
		}));
		return (
			<Box flexDirection="column" marginTop={1}>
				<Text bold color="cyan">
					Select a provider:
				</Text>
				<SelectInput
					items={items}
					onSelect={async (item) => {
						setProviderId(item.value);
						const prov = registry.providers[item.value];
						if (prov === undefined) {
							setStep('selectModel');
							return;
						}
						const config = loadConfig();
						let merged = getAvailableModels(prov.models, config.providers[item.value]);

						if (
							prov.sdkAdapter === 'openai-compatible' &&
							prov.baseUrl &&
							!prov.requiresApiKey
						) {
							setStep('loadingModels');
							const discovered = await fetchOpenAICompatibleModels(prov.baseUrl);
							const combined = new Set([...discovered, ...merged]);
							merged = [...combined];
						}

						setAvailableModels(merged);
						if (merged.length === 0) {
							setStep('enterCustomModel');
						} else {
							setStep('selectModel');
						}
					}}
				/>
			</Box>
		);
	}

	if (step === 'selectModel') {
		const provider = registry.providers[providerId];
		if (provider === undefined) {
			return <Text color="red">Provider not found. Press Esc to go back.</Text>;
		}
		const items: Item[] = [
			...availableModels.map((m) => ({ label: m, value: m })),
			{ label: '+ Enter custom model ID…', value: CUSTOM_MODEL_VALUE },
		];
		return (
			<Box flexDirection="column" marginTop={1}>
				<Text bold color="cyan">
					Select a model for {provider.name}:
				</Text>
				<SelectInput
					items={items}
					onSelect={(item) => {
						if (item.value === CUSTOM_MODEL_VALUE) {
							setCustomModelInput('');
							setStep('enterCustomModel');
							return;
						}
						proceedAfterModel(providerId, item.value, false);
					}}
				/>
			</Box>
		);
	}

	if (step === 'enterCustomModel') {
		const provider = registry.providers[providerId];
		return (
			<Box flexDirection="column" marginTop={1}>
				<Text bold color="cyan">
					Enter model ID for {provider?.name ?? providerId}:
				</Text>
				<Text color="gray" dimColor>
					Any model supported by this provider&apos;s API works (saved locally to ~/.astra/config.json).
				</Text>
				<Box marginTop={1}>
					<Text color="green">{'> '}</Text>
					<TextInput
						value={customModelInput}
						onChange={setCustomModelInput}
						placeholder="e.g. gpt-6.2-sol, gemini-4-neon, deepseek-v4-pro, llama3.3"
						onSubmit={(value) => {
							const trimmed = value.trim();
							if (trimmed === '') return;
							proceedAfterModel(providerId, trimmed, true);
						}}
					/>
				</Box>
			</Box>
		);
	}

	if (step === 'keySource') {
		const provider = registry.providers[providerId];
		const envVar = provider?.envVar ?? '';
		const items: Item[] = [
			{ label: `Use environment variable (${envVar})`, value: 'env' },
			{ label: 'Enter & store an API key', value: 'enter' },
		];
		return (
			<Box flexDirection="column" marginTop={1}>
				<Text bold color="cyan">
					Found {envVar} in your environment
				</Text>
				<Text color="gray" dimColor>
					Astra can use it directly — storing a key is optional.
				</Text>
				<SelectInput
					items={items}
					onSelect={async (item) => {
						if (item.value === 'env') {
							await persistProvider(providerId, model, null, isCustomModel);
							onSaved?.();
							setStep('saved');
						} else {
							setStep('enterApiKey');
						}
					}}
				/>
			</Box>
		);
	}

	if (step === 'enterApiKey') {
		const provider = registry.providers[providerId];
		return (
			<Box flexDirection="column" marginTop={1}>
				<Text bold color="cyan">
					Enter API Key for {provider?.name ?? providerId}:
				</Text>
				<Box>
					<Text color="green">{'> '}</Text>
					<TextInput
						value={apiKey}
						onChange={setApiKey}
						mask="*"
						placeholder="paste key (hidden)"
						onSubmit={async (value) => {
							const trimmed = value.trim();
							if (trimmed === '') return;
							await persistProvider(providerId, model, trimmed, isCustomModel);
							onSaved?.();
							setStep('saved');
						}}
					/>
				</Box>
				<Text color="gray" dimColor>
					Stored in plain text at ~/.astra/astra-cred.json
				</Text>
			</Box>
		);
	}

	return (
		<Box flexDirection="column" marginTop={1}>
			<Text color="green">
				✓ Saved. &quot;{providerId}/{model}&quot; is now active.
			</Text>
			<Text color="gray" dimColor>
				Press Esc to return.
			</Text>
		</Box>
	);
}
