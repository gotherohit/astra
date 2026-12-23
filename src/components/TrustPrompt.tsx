import { Box, Text } from 'ink';
import SelectInput from 'ink-select-input';
import type { ProjectTrust } from '../config/trust.js';

const MAX_LINES = 12;

interface TrustPromptProps {
	trust: ProjectTrust;
	onDecision: (accepted: boolean) => void;
}

/** Shown before anything a repository ships can run. */
export function TrustPrompt({ trust, onDecision }: TrustPromptProps) {
	return (
		<Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={2} paddingY={1} marginY={1}>
			<Text bold color="yellow">
				Do you trust this folder?
			</Text>
			<Text>It contains settings that can run programs on your computer ({trust.files.join(', ')}):</Text>
			<Box flexDirection="column" marginY={1}>
				{trust.details.slice(0, MAX_LINES).map((line, i) => (
					<Text key={i} color="cyan" wrap="wrap">
						• {line}
					</Text>
				))}
				{trust.details.length > MAX_LINES && (
					<Text color="red">
						… and {trust.details.length - MAX_LINES} more. Read the files before you accept.
					</Text>
				)}
			</Box>
			<SelectInput
				items={[
					{ label: 'No, keep them off (Astra still works)', value: false },
					{ label: 'Yes, I trust whoever wrote them', value: true },
				]}
				onSelect={(item) => onDecision(item.value)}
			/>
		</Box>
	);
}
