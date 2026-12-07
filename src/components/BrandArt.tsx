import { Box, Text } from 'ink';
import { buildHalfBlockRows } from '../theme/brand.js';

const BRAIN_ROWS = buildHalfBlockRows();

export function BrandArt() {
	return (
		<Box flexDirection="column">
			{BRAIN_ROWS.map((spans, rowIdx) => (
				<Text key={rowIdx}>
					{spans.map((span, spanIdx) => (
						<Text key={spanIdx} color={span.fg} backgroundColor={span.bg}>
							{span.text}
						</Text>
					))}
				</Text>
			))}
		</Box>
	);
}
