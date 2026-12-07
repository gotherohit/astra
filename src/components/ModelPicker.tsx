import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import SelectInput from 'ink-select-input';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import {
	fetchOpenAICompatibleModels,
	loadRegistry,
} from '../config/registry.js';
import {
	getAvailableModels,
	loadConfig,
	setProviderModel,
} from '../config/config.js';
import { resolveApiKey } from '../config/credentials/index.js';

const CUSTOM_VALUE = '__custom__';

interface ModelPickerProps {
	onComplete: (message: string) => void;
}

export function ModelPicker({ onComplete }: ModelPickerProps) {
	const [loading, setLoading] = useState(true);
	const [providerId, setProviderId] = useState<string | null>(null);
	const [providerName, setProviderName] = useState<string>('');
	const [currentModel, setCurrentModel] = useState<string>('');
	const [models, setModels] = useState<string[]>([]);
	const [enteringCustom, setEnteringCustom] = useState(false);
	const [customInput, setCustomInput] = useState('');

	useEffect(() => {
		async function load() {
			const config = loadConfig();
			if (config.activeProvider === null) {
				onComplete('No active provider configured. Run /config first.');
				return;
			}
			const pid = config.activeProvider;
			const pc = config.providers[pid];
			const registry = await loadRegistry();
			const info = registry.providers[pid];

			let list = getAvailableModels(info?.models ?? [], pc);
			if (info?.sdkAdapter === 'openai-compatible' && info.baseUrl) {
				const apiKey = await resolveApiKey(pid, registry, config);
				if (!info.requiresApiKey || apiKey) {
					const discovered = await fetchOpenAICompatibleModels(info.baseUrl, apiKey);
					list = [...new Set([...list, ...discovered])];
				}
			}

			setProviderId(pid);
			setProviderName(info?.name ?? pid);
			setCurrentModel(pc?.selectedModel ?? '');
			setModels(list);
			setLoading(false);
		}
		void load();
	}, [onComplete]);

	if (loading) {
		return (
			<Box marginTop={1}>
				<Text color="yellow">
					<Spinner type="dots" /> Loading models...
				</Text>
			</Box>
		);
	}

	if (providerId === null) {
		return null;
	}

	if (enteringCustom) {
		return (
			<Box flexDirection="column" marginTop={1}>
				<Text bold color="cyan">
					Add custom model ID for {providerName}:
				</Text>
				<Text color="gray" dimColor>
					Saved locally to ~/.astra/config.json — no online registry update required.
				</Text>
				<Box marginTop={1}>
					<Text color="green">{'> '}</Text>
					<TextInput
						value={customInput}
						onChange={setCustomInput}
						placeholder="Enter exact provider model ID"
						onSubmit={(val) => {
							const trimmed = val.trim();
							if (trimmed === '') return;
							setProviderModel(providerId, trimmed, { saveAsCustom: true });
							onComplete(`Switched to custom model "${providerId}/${trimmed}" (saved locally).`);
						}}
					/>
				</Box>
			</Box>
		);
	}

	const items = [
		...models.map((m) => ({
			label: m === currentModel ? `${m} (active)` : m,
			value: m,
		})),
		{ label: '+ Add / enter custom model ID…', value: CUSTOM_VALUE },
	];

	return (
		<Box flexDirection="column" marginTop={1}>
			<Text bold color="cyan">
				Switch model for {providerName} (Esc to cancel):
			</Text>
			<SelectInput
				items={items}
				onSelect={(item) => {
					if (item.value === CUSTOM_VALUE) {
						setEnteringCustom(true);
						return;
					}
					setProviderModel(providerId, item.value);
					onComplete(`Switched active model to "${providerId}/${item.value}".`);
				}}
			/>
		</Box>
	);
}
