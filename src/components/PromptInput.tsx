import { useState, useEffect } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { BRAND } from '../theme/brand.js';

interface PromptInputProps {
	value: string;
	isDisabled: boolean;
	promptHistory?: string[];
	onChange: (value: string) => void;
	onSubmit: (value: string) => void;
}

export function PromptInput({
	value,
	isDisabled,
	promptHistory = [],
	onChange,
	onSubmit,
}: PromptInputProps) {
	const [historyIndex, setHistoryIndex] = useState<number>(-1);
	const [draft, setDraft] = useState<string>('');
	// Bumping cursorKey remounts TextInput so ink-text-input places cursor at end of recalled prompt
	const [cursorKey, setCursorKey] = useState<number>(0);

	useEffect(() => {
		if (value === '') {
			setHistoryIndex(-1);
		}
	}, [value]);

	useInput(
		(_input, key) => {
			if (isDisabled || promptHistory.length === 0) return;

			if (key.upArrow) {
				if (historyIndex === -1) {
					setDraft(value);
					const nextIdx = promptHistory.length - 1;
					setHistoryIndex(nextIdx);
					onChange(promptHistory[nextIdx] ?? '');
					setCursorKey((k) => k + 1);
				} else if (historyIndex > 0) {
					const nextIdx = historyIndex - 1;
					setHistoryIndex(nextIdx);
					onChange(promptHistory[nextIdx] ?? '');
					setCursorKey((k) => k + 1);
				}
			} else if (key.downArrow) {
				if (historyIndex === -1) return;
				if (historyIndex < promptHistory.length - 1) {
					const nextIdx = historyIndex + 1;
					setHistoryIndex(nextIdx);
					onChange(promptHistory[nextIdx] ?? '');
					setCursorKey((k) => k + 1);
				} else {
					setHistoryIndex(-1);
					onChange(draft);
					setCursorKey((k) => k + 1);
				}
			}
		},
		{ isActive: !isDisabled },
	);

	return (
		<Box marginTop={1}>
			<Text color={BRAND.orange} bold>
				{'❯ '}
			</Text>
			{isDisabled ? (
				<Text color="gray" dimColor>
					working… (press Esc to cancel)
				</Text>
			) : (
				<TextInput
					key={cursorKey}
					value={value}
					onChange={onChange}
					onSubmit={(submitted) => {
						setHistoryIndex(-1);
						setDraft('');
						onSubmit(submitted);
					}}
					placeholder="Type a message, or /help for commands"
				/>
			)}
		</Box>
	);
}
