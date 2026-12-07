import { Box, Text } from 'ink';
import { PACKAGE_META } from '../meta.js';

export function Header() {
	return (
		<Box
			flexDirection="column"
			borderStyle="round"
			borderColor="cyan"
			paddingX={2}
			marginBottom={1}
		>
			<Text bold color="cyan">
				ASTRA
			</Text>
			<Text color="gray" dimColor>
				Agentic Terminal Harness v{PACKAGE_META.version}
			</Text>
		</Box>
	);
}
