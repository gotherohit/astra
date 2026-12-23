import { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import { filterModelChoices, listModelChoices, switchModel, type ModelChoice } from '../config/models.js';
import { BRAND } from '../theme/brand.js';

const VISIBLE_ROWS = 12;

interface ModelPickerProps {
	initialQuery?: string;
	onComplete: (message: string) => void;
}

/** Searchable list of every model from every connected provider. */
export function ModelPicker({ initialQuery = '', onComplete }: ModelPickerProps) {
	const [choices, setChoices] = useState<ModelChoice[] | null>(null);
	const [query, setQuery] = useState(initialQuery);
	const [selected, setSelected] = useState(0);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let active = true;
		listModelChoices().then(
			(list) => {
				if (active) setChoices(list);
			},
			(err: unknown) => {
				if (active) setError(err instanceof Error ? err.message : String(err));
			},
		);
		return () => {
			active = false;
		};
	}, []);

	const matches = useMemo(() => filterModelChoices(choices ?? [], query), [choices, query]);
	const index = Math.min(selected, Math.max(0, matches.length - 1));

	const choose = async (ref: string) => {
		const res = await switchModel(ref);
		if (res.ok) onComplete(res.message);
		else setError(res.message);
	};

	useInput((_input, key) => {
		if (matches.length === 0) return;
		if (key.upArrow) setSelected(index === 0 ? matches.length - 1 : index - 1);
		if (key.downArrow) setSelected(index === matches.length - 1 ? 0 : index + 1);
		if (key.pageUp) setSelected(Math.max(0, index - VISIBLE_ROWS));
		if (key.pageDown) setSelected(Math.min(matches.length - 1, index + VISIBLE_ROWS));
	});

	if (choices === null) {
		return (
			<Box marginTop={1}>
				{error ? (
					<Text color="red">⚠ {error}</Text>
				) : (
					<Text color="yellow">
						<Spinner type="dots" /> Loading models…
					</Text>
				)}
			</Box>
		);
	}

	const start = Math.max(0, Math.min(index - Math.floor(VISIBLE_ROWS / 2), matches.length - VISIBLE_ROWS));
	const rows = matches.slice(start, start + VISIBLE_ROWS);
	const width = Math.max(0, ...rows.map((r) => r.ref.length));
	const typedId = query.trim();

	return (
		<Box flexDirection="column" borderStyle="round" borderColor={BRAND.blue} paddingX={2} marginTop={1}>
			<Text bold color={BRAND.blueBright}>
				Switch model
			</Text>
			<Box>
				<Text color={BRAND.orange}>Search: </Text>
				<TextInput
					value={query}
					placeholder="type a model or provider name"
					onChange={(v) => {
						setQuery(v);
						setSelected(0);
						setError(null);
					}}
					onSubmit={() => {
						const target = matches[index]?.ref ?? typedId;
						if (target !== '') void choose(target);
					}}
				/>
			</Box>
			<Box flexDirection="column" marginTop={1}>
				{rows.map((choice, i) => {
					const isSelected = start + i === index;
					const tag = choice.active ? ' ● active' : choice.recent ? ' recent' : '';
					return (
						<Text key={choice.ref} wrap="truncate">
							<Text color={isSelected ? BRAND.orange : 'gray'}>{isSelected ? '❯ ' : '  '}</Text>
							<Text bold={isSelected} color={isSelected ? BRAND.blueBright : BRAND.white}>
								{choice.ref.padEnd(width)}
							</Text>
							<Text color="gray"> {choice.detail}</Text>
							<Text color="green">{tag}</Text>
						</Text>
					);
				})}
				{matches.length === 0 && (
					<Text color="yellow">
						{typedId
							? `No match. Press Enter to use "${typedId}" as an exact model ID.`
							: 'No provider is connected yet. Run /config to add one.'}
					</Text>
				)}
			</Box>
			{error && <Text color="red">⚠ {error}</Text>}
			<Box marginTop={1}>
				<Text color="gray" dimColor>
					{matches.length} model{matches.length === 1 ? '' : 's'} · ↑/↓ choose · Enter switch · Esc close ·
					/config connects a provider, /provider adds a base URL
				</Text>
			</Box>
		</Box>
	);
}
