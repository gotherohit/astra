import { Box, Text } from 'ink';
import SelectInput from 'ink-select-input';
import type { PermissionDecision, PermissionRequest } from '../agent/permissions.js';

interface PermissionPromptProps {
	request: PermissionRequest;
	onDecision: (decision: PermissionDecision) => void;
}

interface OptionItem {
	label: string;
	value: PermissionDecision;
}

export function PermissionPrompt({ request, onDecision }: PermissionPromptProps) {
	const isHighRisk = request.risk === 'high';
	const items: OptionItem[] = [
		{ label: 'Allow once', value: 'allow-once' },
		...(isHighRisk
			? []
			: [
					{
						label: request.sessionScope
							? `Allow for this session: ${request.sessionScope}`
							: `Allow "${request.toolName}" for this session`,
						value: 'allow-session' as const,
					},
				]),
		{ label: 'Deny', value: 'deny' },
	];

	return (
		<Box
			flexDirection="column"
			borderStyle="round"
			borderColor={isHighRisk ? 'red' : 'yellow'}
			paddingX={2}
			paddingY={1}
			marginY={1}
		>
			<Text bold color={isHighRisk ? 'red' : 'yellow'}>
				{isHighRisk ? '⚠ HIGH-RISK PERMISSION REQUEST' : 'Permission Required'}
			</Text>
			<Text>
				Tool: <Text bold color="magenta">{request.toolName}</Text>
			</Text>
			<Text wrap="wrap">
				Action: <Text color="cyan">{request.summary}</Text>
			</Text>
			<Text color="gray" dimColor>
				Reason: {request.reason}
			</Text>
			<Box marginTop={1}>
				<SelectInput
					items={items}
					onSelect={(item) => onDecision(item.value)}
				/>
			</Box>
		</Box>
	);
}
