import { Box, Text } from 'ink';
import { PACKAGE_META } from '../meta.js';
import { BRAND } from '../theme/brand.js';
import { BrandArt } from './BrandArt.js';

export function Header() {
	return (
		<Box
			flexDirection="row"
			alignItems="center"
			gap={3}
			borderStyle="round"
			borderColor={BRAND.blue}
			paddingX={2}
			paddingY={1}
			marginBottom={1}
		>
			<BrandArt />

			<Box flexDirection="column">
				<Box gap={1}>
					<Text bold color={BRAND.white}>
						ASTRA
					</Text>
					<Text color={BRAND.muted} dimColor>
						v{PACKAGE_META.version}
					</Text>
				</Box>

				<Box>
					<Text color={BRAND.orange}>━━━━━━━━</Text>
					<Text color={BRAND.blueBright}>━━━━━━━━</Text>
				</Box>

				<Text color={BRAND.muted}>
					Agentic Terminal Harness
				</Text>

				<Box marginTop={1}>
					<Text color={BRAND.muted} dimColor>
						by{' '}
					</Text>
					<Text bold color={BRAND.orange}>
						MO
					</Text>
					<Text bold color={BRAND.blueBright}>
						RE
					</Text>
				</Box>
			</Box>
		</Box>
	);
}
