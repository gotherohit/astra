import { useState, useEffect } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { BRAND } from '../theme/brand.js';

export interface FormSelectOption {
	label: string;
	value: string;
}

export type FormField =
	| {
			id: string;
			kind: 'select';
			label: string;
			options: FormSelectOption[];
			value: string;
			hint?: string;
			alwaysShowHint?: boolean;
			onChange: (value: string) => void;
	  }
	| {
			id: string;
			kind: 'text';
			label: string;
			value: string;
			placeholder?: string;
			mask?: string;
			hint?: string;
			alwaysShowHint?: boolean;
			onChange: (value: string) => void;
	  };

interface FormBoxProps {
	title: string;
	subtitle?: string;
	fields: FormField[];
	submitLabel?: string;
	cancelLabel?: string;
	error?: string | null;
	onSubmit: () => void;
	onCancel: () => void;
}

/**
 * Unified all-in-one terminal form dialog.
 * Displays all fields at once inside a bordered panel:
 * - ↑/↓ or Tab/Shift+Tab moves between fields and the Submit/Cancel action row
 * - ←/→ cycles options on select fields or toggles Submit/Cancel on the action row
 * - Enter advances to the next field, or executes Submit/Cancel on the action row
 */
export function FormBox({
	title,
	subtitle,
	fields,
	submitLabel = 'Save',
	cancelLabel = 'Cancel',
	error,
	onSubmit,
	onCancel,
}: FormBoxProps) {
	// Index 0..fields.length-1 are fields; index === fields.length is the Submit/Cancel action row
	const [focusIdx, setFocusIdx] = useState<number>(0);
	const [actionChoice, setActionChoice] = useState<'submit' | 'cancel'>('submit');

	useEffect(() => {
		if (focusIdx > fields.length) {
			setFocusIdx(fields.length);
		}
	}, [fields.length, focusIdx]);

	const totalSlots = fields.length + 1;
	const activeField = focusIdx < fields.length ? fields[focusIdx] : undefined;

	useInput((input, key) => {
		if (key.escape) {
			onCancel();
			return;
		}

		if (key.upArrow || (key.shift && key.tab)) {
			setFocusIdx((prev) => (prev <= 0 ? totalSlots - 1 : prev - 1));
			return;
		}

		if (key.downArrow || key.tab) {
			setFocusIdx((prev) => (prev >= totalSlots - 1 ? 0 : prev + 1));
			return;
		}

		// Action row (Save / Cancel)
		if (focusIdx === fields.length) {
			if (key.leftArrow || key.rightArrow || input === ' ') {
				setActionChoice((c) => (c === 'submit' ? 'cancel' : 'submit'));
				return;
			}
			if (key.return) {
				if (actionChoice === 'submit') onSubmit();
				else onCancel();
				return;
			}
			return;
		}

		// Select field inline cycling
		if (activeField?.kind === 'select') {
			const opts = activeField.options;
			if (opts.length === 0) return;
			const curIdx = Math.max(
				0,
				opts.findIndex((o) => o.value === activeField.value),
			);
			if (key.leftArrow) {
				const next = opts[curIdx <= 0 ? opts.length - 1 : curIdx - 1];
				if (next) activeField.onChange(next.value);
				return;
			}
			if (key.rightArrow || input === ' ') {
				const next = opts[curIdx >= opts.length - 1 ? 0 : curIdx + 1];
				if (next) activeField.onChange(next.value);
				return;
			}
			if (key.return) {
				setFocusIdx((prev) => Math.min(fields.length, prev + 1));
			}
		}
	});

	const labelWidth = Math.max(12, ...fields.map((f) => f.label.length + 1));

	return (
		<Box
			flexDirection="column"
			borderStyle="round"
			borderColor={BRAND.blue}
			paddingX={2}
			paddingY={1}
			marginTop={1}
		>
			<Text bold color={BRAND.blueBright}>
				{title}
			</Text>
			{subtitle && (
				<Text color="gray" dimColor>
					{subtitle}
				</Text>
			)}

			<Box flexDirection="column" marginTop={1} gap={0}>
				{fields.map((field, idx) => {
					const isFocused = idx === focusIdx;
					const paddedLabel = field.label.padEnd(labelWidth);

					if (field.kind === 'select') {
						const curIdx = Math.max(
							0,
							field.options.findIndex((o) => o.value === field.value),
						);
						const curOpt = field.options[curIdx];
						const countHint =
							field.options.length > 1
								? ` (${curIdx + 1}/${field.options.length})`
								: '';

						return (
							<Box key={field.id} flexDirection="column">
								<Box gap={1}>
									<Text color={isFocused ? BRAND.orange : 'gray'}>
										{isFocused ? '❯' : ' '}
									</Text>
									<Text bold={isFocused} color={isFocused ? BRAND.white : BRAND.muted}>
										{paddedLabel}
									</Text>
									<Text color={isFocused ? BRAND.orangeBright : 'gray'}>◀</Text>
									<Text
										bold={isFocused}
										color={isFocused ? BRAND.blueBright : BRAND.white}
									>
										{curOpt?.label ?? '(none)'}
									</Text>
									<Text color={isFocused ? BRAND.orangeBright : 'gray'}>▶</Text>
									<Text color="gray" dimColor>
										{countHint}
									</Text>
								</Box>
								{field.hint && (
									<Box paddingLeft={labelWidth + 3}>
										<Text color="gray" dimColor>
											{field.hint}
										</Text>
									</Box>
								)}
							</Box>
						);
					}

					// kind === 'text'
					return (
						<Box key={field.id} flexDirection="column">
							<Box gap={1}>
								<Text color={isFocused ? BRAND.orange : 'gray'}>
									{isFocused ? '❯' : ' '}
								</Text>
								<Text bold={isFocused} color={isFocused ? BRAND.white : BRAND.muted}>
									{paddedLabel}
								</Text>
								{isFocused ? (
									<TextInput
										value={field.value}
										onChange={field.onChange}
										placeholder={field.placeholder}
										mask={field.mask}
										onSubmit={() => {
											setFocusIdx((prev) => Math.min(fields.length, prev + 1));
										}}
									/>
								) : (
									<Text color={field.value ? BRAND.white : 'gray'} dimColor={!field.value}>
										{field.value
											? field.mask
												? field.mask.repeat(Math.min(field.value.length, 24))
												: field.value
											: (field.placeholder ?? '')}
									</Text>
								)}
							</Box>
							{field.hint && (isFocused || field.alwaysShowHint) && (
								<Box paddingLeft={labelWidth + 3}>
									<Text color="gray" dimColor>
										{field.hint}
									</Text>
								</Box>
							)}
						</Box>
					);
				})}
			</Box>

			{error && (
				<Box marginTop={1}>
					<Text color="red">⚠ {error}</Text>
				</Box>
			)}

			<Box marginTop={1} gap={3}>
				<Text
					bold={focusIdx === fields.length && actionChoice === 'submit'}
					color={
						focusIdx === fields.length && actionChoice === 'submit'
							? BRAND.white
							: BRAND.blueBright
					}
					backgroundColor={
						focusIdx === fields.length && actionChoice === 'submit'
							? BRAND.blue
							: undefined
					}
				>
					{` ${submitLabel} `}
				</Text>
				<Text
					bold={focusIdx === fields.length && actionChoice === 'cancel'}
					color={
						focusIdx === fields.length && actionChoice === 'cancel'
							? BRAND.white
							: 'gray'
					}
					backgroundColor={
						focusIdx === fields.length && actionChoice === 'cancel'
							? BRAND.orangeDark
							: undefined
					}
				>
					{` ${cancelLabel} `}
				</Text>
			</Box>

			<Box marginTop={1}>
				<Text color="gray" dimColor>
					↑/↓ or Tab: move · ←/→: change option · Enter: next/confirm · Esc: cancel
				</Text>
			</Box>
		</Box>
	);
}
