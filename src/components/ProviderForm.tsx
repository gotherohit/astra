import { useState } from 'react';
import { loadConfig, type CustomApi } from '../config/config.js';
import {
	CUSTOM_API_LABELS,
	formatModelList,
	saveCustomProvider,
	testCustomProvider,
	type CustomProviderInput,
} from '../config/customProviders.js';
import { FormBox, type FormField } from './FormBox.js';

const NEW = '';

interface ProviderFormProps {
	onSaved: (id: string, notice: string) => void;
	onCancel: () => void;
}

/** Add or edit an endpoint by base URL. The connection is tested before saving. */
export function ProviderForm({ onSaved, onCancel }: ProviderFormProps) {
	const existing = loadConfig().customProviders ?? {};
	const [editing, setEditing] = useState(NEW);
	const [name, setName] = useState('');
	const [baseUrl, setBaseUrl] = useState('');
	const [api, setApi] = useState<CustomApi>('openai');
	const [requiresApiKey, setRequiresApiKey] = useState(true);
	const [apiKey, setApiKey] = useState('');
	const [envVar, setEnvVar] = useState('');
	const [models, setModels] = useState('');
	const [message, setMessage] = useState<string | null>(null);
	const [isBusy, setIsBusy] = useState(false);
	/** Set after a failed test, so submitting again saves anyway. */
	const [canSaveAnyway, setCanSaveAnyway] = useState(false);

	const edit = <T,>(set: (value: T) => void) => (value: T) => {
		set(value);
		setMessage(null);
		setCanSaveAnyway(false);
	};

	const load = (id: string) => {
		const p = existing[id];
		setEditing(id);
		setName(p?.name ?? '');
		setBaseUrl(p?.baseUrl ?? '');
		setApi(p?.api ?? 'openai');
		setRequiresApiKey(p?.requiresApiKey ?? true);
		setEnvVar(p?.envVar ?? '');
		setModels(p ? formatModelList(p.models) : '');
		setApiKey('');
		setMessage(null);
		setCanSaveAnyway(false);
	};

	const fields: FormField[] = [
		...(Object.keys(existing).length > 0
			? ([
					{
						id: 'editing',
						kind: 'select',
						label: 'Provider',
						value: editing,
						options: [
							{ label: '+ New provider', value: NEW },
							...Object.entries(existing).map(([id, p]) => ({ label: `Edit ${p.name}`, value: id })),
						],
						onChange: load,
					},
				] satisfies FormField[])
			: []),
		{ id: 'name', kind: 'text', label: 'Name', value: name, placeholder: 'e.g. Company Gateway', onChange: edit(setName) },
		{
			id: 'baseUrl',
			kind: 'text',
			label: 'Base URL',
			value: baseUrl,
			placeholder: 'https://api.example.com/v1',
			hint: 'The part before /chat/completions. http:// is allowed only for local servers.',
			onChange: edit(setBaseUrl),
		},
		{
			id: 'api',
			kind: 'select',
			label: 'API format',
			value: api,
			options: Object.entries(CUSTOM_API_LABELS).map(([value, label]) => ({ value, label })),
			onChange: (v) => edit(setApi)(v as CustomApi),
		},
		{
			id: 'requiresApiKey',
			kind: 'select',
			label: 'API key',
			value: requiresApiKey ? 'yes' : 'no',
			options: [
				{ label: 'Needed', value: 'yes' },
				{ label: 'Not needed (local server)', value: 'no' },
			],
			onChange: (v) => edit(setRequiresApiKey)(v === 'yes'),
		},
		...(requiresApiKey
			? ([
					{
						id: 'apiKey',
						kind: 'text',
						label: 'Key',
						value: apiKey,
						mask: '*',
						placeholder: editing ? 'leave empty to keep the saved key' : 'paste the key (hidden)',
						hint: 'Sent only to the base URL above.',
						onChange: edit(setApiKey),
					},
					{
						id: 'envVar',
						kind: 'text',
						label: 'or env var',
						value: envVar,
						placeholder: 'optional, e.g. MY_GATEWAY_KEY',
						onChange: edit(setEnvVar),
					},
				] satisfies FormField[])
			: []),
		{
			id: 'models',
			kind: 'text',
			label: 'Models',
			value: models,
			placeholder: 'optional — found automatically when the server lists them',
			hint: 'Comma-separated. Add a context size with a colon: my-model:128000',
			onChange: edit(setModels),
		},
	];

	const submit = async () => {
		if (isBusy) return;
		const input: CustomProviderInput = {
			...(editing ? { id: editing } : {}),
			name,
			baseUrl,
			api,
			requiresApiKey,
			apiKey,
			envVar,
			models,
		};
		setIsBusy(true);
		try {
			let found = '';
			if (!canSaveAnyway) {
				setMessage('Testing the connection…');
				const test = await testCustomProvider(input);
				const isListMissing = test.status === 404 && models.trim() !== '';
				if (!test.ok && !isListMissing) {
					setMessage(`${test.error ?? 'The test failed.'} Submit again to save it anyway.`);
					setCanSaveAnyway(true);
					return;
				}
				if (test.ok) found = ` Connected: ${test.models.length} model${test.models.length === 1 ? '' : 's'} found.`;
			}
			const saved = await saveCustomProvider(input);
			if (!saved.ok) {
				setMessage(saved.error);
				return;
			}
			onSaved(saved.id, `Saved provider "${saved.id}".${saved.note ? ` ${saved.note}.` : ''}${found} Pick a model:`);
		} finally {
			setIsBusy(false);
		}
	};

	return (
		<FormBox
			title="Custom provider"
			subtitle="Connect any OpenAI- or Anthropic-compatible endpoint"
			fields={fields}
			submitLabel={canSaveAnyway ? 'Save anyway' : 'Test & Save'}
			error={message}
			onSubmit={() => {
				void submit();
			}}
			onCancel={onCancel}
		/>
	);
}
