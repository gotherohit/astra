import { Box, Text } from 'ink';
import type { ActiveModelSummary } from '../agent/model.js';
import type { AppStatus, SessionUsage } from '../agent/types.js';
import type { ReasoningEffort } from '../config/config.js';
import { BRAND } from '../theme/brand.js';

interface StatusBarProps {
	model: ActiveModelSummary;
	effort: ReasoningEffort;
	mcpConnectedCount: number;
	cwd: string;
	usage: SessionUsage;
	status: AppStatus;
	hasSummary: boolean;
}

function shortenPath(fullPath: string, maxLen: number = 28): string {
	if (fullPath.length <= maxLen) return fullPath;
	return '…' + fullPath.slice(fullPath.length - (maxLen - 1));
}

export function StatusBar({
	model,
	effort,
	mcpConnectedCount,
	cwd,
	usage,
	status,
	hasSummary,
}: StatusBarProps) {
	const modelLabel =
		model.providerId && model.modelId
			? `${model.providerId}/${model.modelId}`
			: 'unconfigured (/config)';

	const hint =
		status === 'running'
			? 'Esc: cancel'
			: status === 'configuring' ||
				  status === 'selecting-model' ||
				  status === 'selecting-session' ||
				  status === 'managing-mcp'
				? 'Esc: back'
				: '/help';

	return (
		<Box
			borderStyle="single"
			borderColor="gray"
			borderTop={true}
			borderBottom={false}
			borderLeft={false}
			borderRight={false}
			marginTop={1}
			justifyContent="space-between"
			gap={2}
		>
			<Box gap={2} flexShrink={1}>
				<Text color={model.modelId ? BRAND.blueBright : BRAND.orangeBright} wrap="truncate">
					{modelLabel}
				</Text>
				<Text color="gray" dimColor wrap="truncate">
					{shortenPath(cwd)}
				</Text>
			</Box>
			<Box gap={2} flexShrink={0}>
				{mcpConnectedCount > 0 && (
					<Text color={BRAND.blueBright}>mcp:{mcpConnectedCount}</Text>
				)}
				{model.supportsEffort && (
					<Text color="gray" dimColor>
						effort:{effort}
					</Text>
				)}
				{hasSummary && (
					<Text color={BRAND.orange} dimColor>
						[compacted]
					</Text>
				)}
				<Text color="gray" dimColor>
					{usage.totalTokens.toLocaleString()} tok
				</Text>
				<Text color="gray" dimColor>
					{hint}
				</Text>
			</Box>
		</Box>
	);
}
