import { useState, useEffect, useMemo } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { filterSlashSuggestions, textToContinue, type SlashSuggestion } from '../commands/index.js';
import { extractActiveAtQuery, filterFileMentions } from '../agent/mentions.js';
import type { SkillInfo } from '../skills/index.js';
import { BRAND } from '../theme/brand.js';

const MAX_VISIBLE_SUGGESTIONS = 8;

interface PromptInputProps {
	value: string;
	isDisabled: boolean;
	promptHistory?: string[];
	skills?: SkillInfo[];
	workspaceFiles?: string[];
	onChange: (value: string) => void;
	onSubmit: (value: string) => void;
}

const labelOf = (item: SlashSuggestion): string =>
	item.takes === undefined ? item.command : `${item.command} ${item.takes}`;

export function PromptInput({
	value,
	isDisabled,
	promptHistory = [],
	skills = [],
	workspaceFiles = [],
	onChange,
	onSubmit,
}: PromptInputProps) {
	const [historyIndex, setHistoryIndex] = useState<number>(-1);
	const [draft, setDraft] = useState<string>('');
	const [cursorKey, setCursorKey] = useState<number>(0);
	const [selectedIndex, setSelectedIndex] = useState<number>(0);
	const [menuDismissed, setMenuDismissed] = useState<boolean>(false);

	// Mode 1: commands and skills ("/k"), or the options of a command ("/keys s")
	const slashSuggestions = useMemo(() => filterSlashSuggestions(value, skills), [value, skills]);
	const isSlashQuery = slashSuggestions.length > 0;

	// Mode 2: @file mention picker (typing @... anywhere in prompt)
	const atMatch = useMemo(
		() => (!isSlashQuery ? extractActiveAtQuery(value) : null),
		[isSlashQuery, value],
	);
	const fileSuggestions = useMemo(
		() => (atMatch !== null ? filterFileMentions(atMatch.query, workspaceFiles) : []),
		[atMatch, workspaceFiles],
	);

	// A recalled prompt opens no menu, so the arrows keep walking through the history.
	const canShowMenu = !isDisabled && !menuDismissed && historyIndex === -1;
	const showSlashMenu = canShowMenu && isSlashQuery;
	const showFileMenu =
		canShowMenu && !showSlashMenu && atMatch !== null && fileSuggestions.length > 0;
	const activeListLength = showSlashMenu
		? slashSuggestions.length
		: showFileMenu
			? fileSuggestions.length
			: 0;

	useEffect(() => {
		if (value === '') {
			setHistoryIndex(-1);
			setMenuDismissed(false);
		}
		if (!value.startsWith('/') && atMatch === null) {
			setMenuDismissed(false);
		}
		setSelectedIndex(0);
	}, [value, atMatch]);

	const applyFileSuggestion = (filePath: string) => {
		if (!atMatch) return;
		const before = value.slice(0, atMatch.startIndex);
		onChange(`${before}@${filePath} `);
		setCursorKey((k) => k + 1);
	};

	useInput(
		(_input, key) => {
			if (isDisabled) return;

			if (showSlashMenu || showFileMenu) {
				if (key.escape) {
					setMenuDismissed(true);
					return;
				}
				if (key.upArrow) {
					setSelectedIndex((prev) => (prev <= 0 ? activeListLength - 1 : prev - 1));
					return;
				}
				if (key.downArrow) {
					setSelectedIndex((prev) => (prev >= activeListLength - 1 ? 0 : prev + 1));
					return;
				}
				if (key.tab) {
					if (showSlashMenu) {
						const picked = slashSuggestions[selectedIndex];
						if (picked) {
							onChange(`${picked.command} `);
							setCursorKey((k) => k + 1);
						}
					} else if (showFileMenu) {
						const pickedFile = fileSuggestions[selectedIndex];
						if (pickedFile) applyFileSuggestion(pickedFile);
					}
					return;
				}
				return;
			}

			// Otherwise Up/Down cycles persistent prompt history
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

	const labelWidth = Math.max(18, ...slashSuggestions.map((item) => labelOf(item).length));
	const windowStart = Math.max(
		0,
		Math.min(
			selectedIndex - Math.floor(MAX_VISIBLE_SUGGESTIONS / 2),
			Math.max(0, activeListLength - MAX_VISIBLE_SUGGESTIONS),
		),
	);

	return (
		<Box flexDirection="column" marginTop={1}>
			{/* Menus open above, so the line being typed never moves */}
			{showSlashMenu && (
				<Box
					flexDirection="column"
					borderStyle="round"
					borderColor={BRAND.blue}
					paddingX={1}
				>
					{slashSuggestions
						.slice(windowStart, windowStart + MAX_VISIBLE_SUGGESTIONS)
						.map((item, idx) => {
							const actualIndex = windowStart + idx;
							const isSelected = actualIndex === selectedIndex;
							const label = labelOf(item).padEnd(labelWidth);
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
					<Text color="gray" dimColor>
						↑/↓ navigate · Tab autocomplete · Enter run · Esc dismiss (
						{selectedIndex + 1}/{slashSuggestions.length})
					</Text>
				</Box>
			)}

			{showFileMenu && (
				<Box
					flexDirection="column"
					borderStyle="round"
					borderColor={BRAND.orange}
					paddingX={1}
				>
					{fileSuggestions
						.slice(windowStart, windowStart + MAX_VISIBLE_SUGGESTIONS)
						.map((filePath, idx) => {
							const actualIndex = windowStart + idx;
							const isSelected = actualIndex === selectedIndex;
							return (
								<Box key={filePath} gap={1}>
									<Text color={isSelected ? BRAND.orange : 'gray'}>
										{isSelected ? '❯' : ' '}
									</Text>
									<Text bold={isSelected} color={isSelected ? BRAND.white : BRAND.blueBright}>
										@{filePath}
									</Text>
								</Box>
							);
						})}
					<Text color="gray" dimColor>
						↑/↓ navigate · Tab/Enter attach file · Esc dismiss (
						{selectedIndex + 1}/{fileSuggestions.length})
					</Text>
				</Box>
			)}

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
							setHistoryIndex(-1);
							onChange(next);
						}}
						onSubmit={(submitted) => {
							if (showFileMenu) {
								const pickedFile = fileSuggestions[selectedIndex];
								if (pickedFile) {
									applyFileSuggestion(pickedFile);
									return;
								}
							}
							setHistoryIndex(-1);
							setDraft('');
							if (showSlashMenu) {
								const picked = slashSuggestions[selectedIndex];
								if (picked) {
									const more = textToContinue(picked, submitted);
									if (more !== null) {
										onChange(more);
										setCursorKey((k) => k + 1);
										return;
									}
									setMenuDismissed(false);
									onSubmit(picked.command);
									return;
								}
							}
							onSubmit(submitted);
						}}
						placeholder="Type a message, / for commands & skills, or @ to attach a file"
					/>
				)}
			</Box>
		</Box>
	);
}
