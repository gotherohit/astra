import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import Spinner from 'ink-spinner';
import { discoverModels, loadRegistry, type Registry } from '../config/registry.js';
import { getAvailableModels, loadConfig } from '../config/config.js';
import { getCredentialStore } from '../config/credentials/index.js';
import { getProviderKey, saveProviderSelection } from '../config/models.js';
import {
	DEFAULT_VERTEX_LOCATION,
	inspectGoogleAdc,
	resolveVertexSettings,
	VERTEX_LOCATION_PRESETS,
	type GoogleAdcInfo,
} from '../config/vertex.js';
import { BRAND } from '../theme/brand.js';
import { FormBox, type FormField } from './FormBox.js';

const CUSTOM_MODEL_VALUE = '__custom__';
const CUSTOM_LOCATION_VALUE = '__custom_location__';

interface ConfigWizardProps {
	onSaved?: (notice?: string) => void;
	onCancel?: () => void;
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
	const [vertexProject, setVertexProject] = useState<string>('');
	const [vertexLocation, setVertexLocation] = useState<string>(DEFAULT_VERTEX_LOCATION);
	const [customVertexLocation, setCustomVertexLocation] = useState<string>('');
	const [adcInfo, setAdcInfo] = useState<GoogleAdcInfo>({ detected: false, source: 'none' });
	const [baseUrl, setBaseUrl] = useState<string>('');
	const [errorMsg, setErrorMsg] = useState<string | null>(null);

	const initProviderFields = async (reg: Registry, pid: string) => {
		const config = loadConfig();
		const prov = reg.providers[pid];
		const pc = config.providers[pid];
		if (!prov) return;

		let list = getAvailableModels(prov.models, pc);
		if (prov.custom || (prov.sdkAdapter === 'openai-compatible' && !prov.requiresApiKey)) {
			const key = prov.requiresApiKey ? await getProviderKey(pid, prov, config) : null;
			const { models } = await discoverModels(prov, key, 2500);
			list = [...new Set([...models, ...list])];
		}

		setBaseUrl(pc?.baseUrl ?? '');
		setModelsByProvider((prev) => ({ ...prev, [pid]: list }));

		const currentModel = pc?.selectedModel ?? list[0] ?? CUSTOM_MODEL_VALUE;
		if (list.includes(currentModel)) {
			setSelectedModel(currentModel);
			setCustomModel('');
		} else {
			setSelectedModel(CUSTOM_MODEL_VALUE);
			setCustomModel(currentModel === CUSTOM_MODEL_VALUE ? '' : currentModel);
		}

		if (prov.sdkAdapter === 'google-vertex') {
			const adc = inspectGoogleAdc();
			const resolved = resolveVertexSettings(pc?.extraAuthConfig, process.env, adc);
			setAdcInfo(adc);
			setVertexProject(resolved.project ?? '');
			if (
				(VERTEX_LOCATION_PRESETS as readonly string[]).includes(resolved.location)
			) {
				setVertexLocation(resolved.location);
				setCustomVertexLocation('');
			} else {
				setVertexLocation(CUSTOM_LOCATION_VALUE);
				setCustomVertexLocation(resolved.location);
			}
			return;
		}

		const envPresent = prov.envVar !== '' && Boolean(process.env[prov.envVar]);
		const store = getCredentialStore(pid, config);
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

	const isVertex = provider?.sdkAdapter === 'google-vertex';
	const vertexLocationOptions = [
		...VERTEX_LOCATION_PRESETS.map((loc) => ({
			label: loc === 'global' ? 'global (recommended for Gemini 3/4)' : loc,
			value: loc,
		})),
		{ label: '+ Enter custom region…', value: CUSTOM_LOCATION_VALUE },
	];

	const adcHint = adcInfo.detected
		? adcInfo.source === 'env-file'
			? `✓ Google ADC detected via GOOGLE_APPLICATION_CREDENTIALS`
			: `✓ Google ADC detected via gcloud application-default credentials`
		: adcInfo.missingEnvPath
			? `⚠ GOOGLE_APPLICATION_CREDENTIALS file not found: ${adcInfo.missingEnvPath}`
			: `⚠ Local ADC not found — run: gcloud auth application-default login`;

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
						placeholder: isVertex
							? 'e.g. gemini-4-carbon, gemini-2.5-pro, claude-sonnet-5-5'
							: 'e.g. gpt-6.2-sol, gemini-4-neon, llama3.3',
						hint: isVertex
							? 'Supports Vertex Gemini models and Claude-on-Vertex (claude-*) via ADC'
							: 'Saved locally to ~/.astra/config.json — works with any provider model ID',
						onChange: setCustomModel,
					},
				] satisfies FormField[])
			: []),
		...(isVertex
			? ([
					{
						id: 'vertexProject',
						kind: 'text',
						label: 'GCP Project',
						value: vertexProject,
						placeholder: 'my-gcp-project-id',
						hint: adcHint,
						alwaysShowHint: true,
						onChange: (v) => {
							setVertexProject(v);
							setErrorMsg(null);
						},
					},
					{
						id: 'vertexLocation',
						kind: 'select',
						label: 'GCP Location',
						value: vertexLocation,
						options: vertexLocationOptions,
						hint: 'Use "global" for frontier Gemini models or pick a GCP region (e.g. us-central1)',
						onChange: (v) => {
							setVertexLocation(v);
							setErrorMsg(null);
						},
					},
					...(vertexLocation === CUSTOM_LOCATION_VALUE
						? ([
								{
									id: 'customVertexLocation',
									kind: 'text',
									label: 'Custom Region',
									value: customVertexLocation,
									placeholder: 'e.g. asia-southeast1, us-west1',
									hint: 'Any valid Google Cloud Vertex AI region identifier',
									onChange: (v) => {
										setCustomVertexLocation(v);
										setErrorMsg(null);
									},
								},
							] satisfies FormField[])
						: []),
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
									hint: 'Saved for your account only (/keys shows where)',
									onChange: setApiKeyInput,
								},
							] satisfies FormField[])
						: []),
				] satisfies FormField[])
			: []),
		...(!isVertex && provider && !provider.custom
			? ([
					{
						id: 'baseUrl',
						kind: 'text',
						label: 'Base URL',
						value: baseUrl,
						placeholder: 'default — change only for a proxy or company gateway',
						hint: 'Requests and your API key go to this address. For a new endpoint use /provider instead.',
						onChange: (v) => {
							setBaseUrl(v);
							setErrorMsg(null);
						},
					},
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

		if (!isVertex && provider?.requiresApiKey && keySource === 'stored' && apiKeyInput.trim() === '') {
			setErrorMsg(`Please enter an API key for ${provider.name} (or switch API Key Mode).`);
			return;
		}
		const res = await saveProviderSelection({
			providerId,
			modelId: finalModel,
			saveAsCustom: isCustom,
			apiKey: keySource === 'stored' ? apiKeyInput : '',
			baseUrl,
			vertexProject,
			vertexLocation: vertexLocation === CUSTOM_LOCATION_VALUE ? customVertexLocation : vertexLocation,
		});
		if (!res.ok) {
			setErrorMsg(res.error);
			return;
		}
		setErrorMsg(null);
		onSaved?.(res.message);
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
