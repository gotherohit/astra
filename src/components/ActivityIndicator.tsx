import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import Spinner from 'ink-spinner';
import type { AgentActivity } from '../agent/types.js';
import { BRAND } from '../theme/brand.js';

interface ActivityIndicatorProps {
	activity: AgentActivity | null;
	startedAt: number | null;
}

function formatChars(n: number): string {
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k chars`;
	return `${n} chars`;
}

function describeActivity(activity: AgentActivity | null): string {
	if (activity === null) return 'Thinking…';
	switch (activity.phase) {
		case 'connecting':
			if (activity.detail) return activity.detail;
			return activity.step > 1
				? `Continuing agent loop (step ${activity.step})…`
				: 'Contacting model…';
		case 'reasoning':
			return activity.chars > 0
				? `Reasoning (${formatChars(activity.chars)})…`
				: 'Reasoning…';
		case 'preparing-tool':
			return activity.chars > 0
				? `Generating "${activity.toolName}" tool call (${formatChars(activity.chars)})…`
				: `Preparing "${activity.toolName}" tool call…`;
		case 'running-tool':
			return `Running ${activity.toolName}(${activity.summary})…`;
		case 'streaming':
			return `Streaming response (${formatChars(activity.chars)})…`;
	}
}

export function ActivityIndicator({ activity, startedAt }: ActivityIndicatorProps) {
	const [elapsedSec, setElapsedSec] = useState<number>(0);

	useEffect(() => {
		if (startedAt === null) {
			setElapsedSec(0);
			return;
		}
		setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
		const timer = setInterval(() => {
			setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
		}, 1000);
		return () => clearInterval(timer);
	}, [startedAt]);

	const reasoningPreview =
		activity?.phase === 'reasoning' && activity.preview ? activity.preview : null;

	return (
		<Box flexDirection="column" marginTop={1}>
			<Box gap={1}>
				<Text color={BRAND.orangeBright}>
					<Spinner type="dots" />
				</Text>
				<Text color={BRAND.orangeBright} wrap="truncate">
					{describeActivity(activity)}
				</Text>
				<Text color="gray" dimColor>
					({elapsedSec}s)
				</Text>
			</Box>
			{reasoningPreview && (
				<Box paddingLeft={2}>
					<Text color="gray" dimColor wrap="truncate">
						{reasoningPreview}
					</Text>
				</Box>
			)}
		</Box>
	);
}
