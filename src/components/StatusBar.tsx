import { Box, Text } from 'ink';
import type { ActiveModelSummary } from '../agent/model.js';
import type { AppStatus, SessionUsage } from '../agent/types.js';

interface StatusBarProps {
	model: ActiveModelSummary;
	cwd: string;
	usage: SessionUsage;
	status: AppStatus;
	hasSummary: boolean;
}

function shortenPath(fullPath: string, maxLen: number = 36): string {
	if (fullPath.length <= maxLen) return fullPath;
	return '…' + fullPath.slice(fullPath.length - (maxLen - 1));
}

export function StatusBar({ model, cwd, usage, status, hasSummary }: StatusBarProps) {
	const modelLabel =
		model.providerId && model.modelId
			? `${model.providerId}/${model.modelId}`
			: 'unconfigured (run /config)';

	const hint =
		status === 'running'
			? 'Esc: cancel'
			: status === 'configuring' || status === 'selecting-model'
				? 'Esc: back'
				: '/help | /model | /usage';

	return (
		<Box
			borderStyle="single"
			borderColor="gray"
			borderTop={true}
			borderBottom={false}
			borderLeft={false}
			borderRight={false}
			paddingTop={0}
			marginTop={1}
			justifyContent="space-between"
		>
			<Box gap={2}>
				<Text color={model.modelId ? 'cyan' : 'yellow'}>{modelLabel}</Text>
				<Text color="gray" dimColor>
					{shortenPath(cwd)}
				</Text>
			</Box>
			<Box gap={2}>
				{hasSummary && (
					<Text color="magenta" dimColor>
						[compacted]
					</Text>
				)}
				<Text color="gray" dimColor>
					tokens: {usage.totalTokens.toLocaleString()}
				</Text>
				<Text color="gray" dimColor>
					{hint}
				</Text>
			</Box>
		</Box>
	);
}
