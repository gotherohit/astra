import { useState, useEffect, useMemo } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { filterSlashSuggestions } from '../commands/index.js';
import type { SkillInfo } from '../skills/index.js';
import { BRAND } from '../theme/brand.js';

const MAX_VISIBLE_SUGGESTIONS = 8;

interface PromptInputProps {
	value: string;
	isDisabled: boolean;
	promptHistory?: string[];
	skills?: SkillInfo[];
	onChange: (value: string) => void;
	onSubmit: (value: string) => void;
}

export function PromptInput({
	value,
	isDisabled,
	promptHistory = [],
	skills = [],
	onChange,
	onSubmit,
}: PromptInputProps) {
	const [historyIndex, setHistoryIndex] = useState<number>(-1);
	const [draft, setDraft] = useState<string>('');
	const [cursorKey, setCursorKey] = useState<number>(0);
	const [selectedIndex, setSelectedIndex] = useState<number>(0);
	const [menuDismissed, setMenuDismissed] = useState<boolean>(false);

	// Show slash autocomplete menu when typing a command/skill name (before any space)
	const isSlashQuery = value.startsWith('/') && !value.includes(' ');
	const suggestions = useMemo(
		() => (isSlashQuery ? filterSlashSuggestions(value, skills) : []),
		[isSlashQuery, value, skills],
	);
	const showMenu = !isDisabled && isSlashQuery && !menuDismissed && suggestions.length > 0;

	useEffect(() => {
		if (value === '') {
			setHistoryIndex(-1);
			setMenuDismissed(false);
		}
		if (!value.startsWith('/')) {
			setMenuDismissed(false);
		}
		setSelectedIndex(0);
	}, [value]);

	useInput(
		(_input, key) => {
			if (isDisabled) return;

			// 1. Slash command & skill palette navigation takes priority when open
			if (showMenu) {
				if (key.escape) {
					setMenuDismissed(true);
					return;
				}
				if (key.upArrow) {
					setSelectedIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
					return;
				}
				if (key.downArrow) {
					setSelectedIndex((prev) => (prev >= suggestions.length - 1 ? 0 : prev + 1));
					return;
				}
				if (key.tab) {
					const picked = suggestions[selectedIndex];
					if (picked) {
						onChange(`${picked.command} `);
						setCursorKey((k) => k + 1);
					}
					return;
				}
				return;
			}

			// 2. Otherwise Up/Down cycles saved prompt history
			if (promptHistory.length === 0) return;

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

	// Sliding viewport for suggestions when > MAX_VISIBLE_SUGGESTIONS
	const windowStart = Math.max(
		0,
		Math.min(
			selectedIndex - Math.floor(MAX_VISIBLE_SUGGESTIONS / 2),
			Math.max(0, suggestions.length - MAX_VISIBLE_SUGGESTIONS),
		),
	);
	const visibleSuggestions = suggestions.slice(
		windowStart,
		windowStart + MAX_VISIBLE_SUGGESTIONS,
	);

	return (
		<Box flexDirection="column" marginTop={1}>
			<Box>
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
						onChange={(next) => {
							setMenuDismissed(false);
							onChange(next);
						}}
						onSubmit={(submitted) => {
							setHistoryIndex(-1);
							setDraft('');
							if (showMenu) {
								const picked = suggestions[selectedIndex];
								if (picked) {
									setMenuDismissed(false);
									onSubmit(picked.command);
									return;
								}
							}
							onSubmit(submitted);
						}}
						placeholder="Type a message, or / to browse commands & skills"
					/>
				)}
			</Box>

			{showMenu && (
				<Box
					flexDirection="column"
					borderStyle="round"
					borderColor={BRAND.blue}
					paddingX={1}
					marginTop={0}
				>
					{visibleSuggestions.map((item, idx) => {
						const actualIndex = windowStart + idx;
						const isSelected = actualIndex === selectedIndex;
						const label = item.command.padEnd(18);
						return (
							<Box key={item.command} gap={1}>
								<Text color={isSelected ? BRAND.orange : 'gray'}>
									{isSelected ? '❯' : ' '}
								</Text>
								<Text
									bold={isSelected}
									color={
										isSelected
											? BRAND.white
											: item.kind === 'skill'
												? BRAND.blueBright
												: BRAND.orangeBright
									}
								>
									{label}
								</Text>
								{item.kind === 'skill' && (
									<Text color={BRAND.blueBright} dimColor={!isSelected}>
										[skill]
									</Text>
								)}
								<Text color="gray" dimColor={!isSelected} wrap="truncate">
									{item.description}
								</Text>
							</Box>
						);
					})}
					<Box marginTop={0}>
						<Text color="gray" dimColor>
							↑/↓ navigate · Tab autocomplete · Enter run · Esc dismiss (
							{selectedIndex + 1}/{suggestions.length})
						</Text>
					</Box>
				</Box>
			)}
		</Box>
	);
}
