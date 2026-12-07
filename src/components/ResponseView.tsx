import { Box, Static, Text } from 'ink';
import type { ConversationTurn, Segment } from '../agent/types.js';
import { Header } from './Header.js';
import { MarkdownText } from './MarkdownText.js';
import { BRAND } from '../theme/brand.js';

interface ResponseViewProps {
	history: ConversationTurn[];
	liveTurn: Segment[];
	sessionKey: number;
}

type StaticItem =
	| { kind: 'header'; id: string }
	| { kind: 'turn'; id: string; turn: ConversationTurn };

function renderSegment(seg: Segment, index: number, isLiveLast: boolean) {
	switch (seg.type) {
		case 'text':
			return <MarkdownText key={index} text={seg.text} showCursor={isLiveLast} />;

		case 'tool-call':
			return (
				<Text key={index} color={BRAND.orangeBright} wrap="wrap">
					⚙ {seg.toolName}({seg.summary ?? JSON.stringify(seg.input)})
				</Text>
			);

		case 'tool-result':
			return (
				<Text
					key={index}
					color={seg.isError ? 'red' : 'gray'}
					dimColor={!seg.isError}
					wrap="wrap"
				>
					↳ {seg.output}
				</Text>
			);
	}
}

function formatTurnMeta(turn: ConversationTurn): string {
	const parts: string[] = [turn.timestamp.toLocaleTimeString()];
	if (turn.durationMs !== undefined) {
		parts.push(`${(turn.durationMs / 1000).toFixed(1)}s`);
	}
	if (turn.usage?.totalTokens !== undefined) {
		parts.push(`${turn.usage.totalTokens.toLocaleString()} tokens`);
	}
	return parts.join(' · ');
}

export function ResponseView({ history, liveTurn, sessionKey }: ResponseViewProps) {
	const isStreaming = liveTurn.length > 0;
	const staticItems: StaticItem[] = [
		{ kind: 'header', id: `header-${sessionKey}` },
		...history.map((turn): StaticItem => ({ kind: 'turn', id: turn.id, turn })),
	];

	return (
		<Box flexDirection="column">
			{/* Static prints header + completed turns once to scrollback in natural top-to-bottom order */}
			<Static key={sessionKey} items={staticItems}>
				{(item) => {
					if (item.kind === 'header') {
						return <Header key={item.id} />;
					}
					const { turn } = item;
					return (
						<Box
							key={turn.id}
							flexDirection="column"
							paddingLeft={2}
							marginBottom={1}
							borderStyle="single"
							borderColor={turn.isSystemNotice ? BRAND.orange : BRAND.blue}
							borderLeft={true}
							borderRight={false}
							borderTop={false}
							borderBottom={false}
						>
							<Box flexDirection="row" gap={1}>
								<Text color={BRAND.orangeBright} bold>
									You:
								</Text>
								<Text wrap="wrap">{turn.userPrompt}</Text>
							</Box>

							<Box flexDirection="column" marginTop={1}>
								<Text color={turn.isSystemNotice ? BRAND.orange : BRAND.blueBright} bold>
									{turn.isSystemNotice ? 'System:' : 'Astra:'}
								</Text>
								{turn.segments && turn.segments.length > 0 ? (
									turn.segments.map((seg, i) => renderSegment(seg, i, false))
								) : (
									<MarkdownText text={turn.agentResponse} />
								)}
							</Box>

							<Text color="gray" dimColor>
								{formatTurnMeta(turn)}
							</Text>
						</Box>
					);
				}}
			</Static>

			{history.length === 0 && !isStreaming && (
				<Box paddingX={1}>
					<Text color="gray" dimColor>
						No conversation yet. Type a message below or run /help.
					</Text>
				</Box>
			)}

			{isStreaming && (
				<Box
					flexDirection="column"
					paddingLeft={2}
					borderStyle="single"
					borderColor={BRAND.blueBright}
					borderLeft={true}
					borderRight={false}
					borderTop={false}
					borderBottom={false}
				>
					<Text color={BRAND.blueBright} bold>
						Astra:
					</Text>
					{liveTurn.map((seg, i) =>
						renderSegment(seg, i, i === liveTurn.length - 1),
					)}
				</Box>
			)}
		</Box>
	);
}
