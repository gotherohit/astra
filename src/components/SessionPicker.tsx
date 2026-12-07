import { useMemo } from 'react';
import { Box, Text } from 'ink';
import SelectInput from 'ink-select-input';
import {
	formatRelativeTime,
	listSessions,
	type SessionSummary,
} from '../storage/sessions.js';
import { BRAND } from '../theme/brand.js';

const NEW_SESSION_VALUE = '__new__';

interface SessionPickerProps {
	cwd: string;
	currentSessionId: string;
	onSelectSession: (sessionId: string) => void;
	onNewSession: () => void;
}

interface PickerItem {
	label: string;
	value: string;
}

function formatSessionLabel(s: SessionSummary, isCurrent: boolean): string {
	const tags: string[] = [
		`${s.turnCount} turn${s.turnCount === 1 ? '' : 's'}`,
		formatRelativeTime(s.updatedAt),
	];
	if (s.hasSummary) tags.push('compacted');
	if (isCurrent) tags.push('current');
	return `${s.title}  (${tags.join(' · ')})`;
}

export function SessionPicker({
	cwd,
	currentSessionId,
	onSelectSession,
	onNewSession,
}: SessionPickerProps) {
	const sessions = useMemo(() => listSessions(cwd), [cwd]);

	const items: PickerItem[] = [
		...sessions.map((s) => ({
			label: formatSessionLabel(s, s.id === currentSessionId),
			value: s.id,
		})),
		{ label: '+ Start a fresh session', value: NEW_SESSION_VALUE },
	];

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
				Resume a session in {cwd}
			</Text>
			<Text color="gray" dimColor>
				{sessions.length === 0
					? 'No saved sessions in this folder yet. Select below or press Esc.'
					: `${sessions.length} saved session${sessions.length === 1 ? '' : 's'} · ↑/↓ to select, Enter to resume, Esc to cancel`}
			</Text>
			<Box marginTop={1}>
				<SelectInput
					items={items}
					limit={10}
					onSelect={(item) => {
						if (item.value === NEW_SESSION_VALUE) {
							onNewSession();
							return;
						}
						onSelectSession(item.value);
					}}
				/>
			</Box>
		</Box>
	);
}
