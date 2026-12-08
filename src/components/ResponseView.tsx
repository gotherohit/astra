import { Box, Static, Text, useStdout } from 'ink';
import type { ConversationTurn, Segment } from '../agent/types.js';
import { Header } from './Header.js';
import { MarkdownText } from './MarkdownText.js';
import { BRAND } from '../theme/brand.js';

interface ResponseViewProps {
	history: ConversationTurn[];
	liveTurn: Segment[];
	activePrompt: string | null;
	sessionKey: number;
}

type StaticItem =
	| { kind: 'header'; id: string }
	| { kind: 'turn'; id: string; turn: ConversationTurn };

/**
 * Clips live streaming segments so Ink's dynamic render area never exceeds the terminal
 * viewport height (`stdout.rows`), preventing cursor-up clamping that causes the prompt
 * input to jump to the top of the screen when a long response finishes.
 * The full untruncated response is always printed into `<Static>` scrollback upon completion.
 */
function buildBoundedLiveSegments(
	liveTurn: Segment[],
	maxLines: number,
	cols: number,
): { segments: Segment[]; clipped: boolean } {
	if (liveTurn.length === 0) return { segments: [], clipped: false };

	const usableCols = Math.max(40, cols - 8);
	const countWrappedLines = (text: string): number =>
		text
			.split('\n')
			.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / usableCols)), 0);

	// Walk from the newest segment backward until we hit our line budget
	const kept: Segment[] = [];
	let usedLines = 0;
	let clipped = false;

	for (let i = liveTurn.length - 1; i >= 0; i--) {
		const seg = liveTurn[i]!;
		if (seg.type === 'text') {
			const remaining = Math.max(2, maxLines - usedLines);
			const lines = seg.text.split('\n');
			const segWrapped = countWrappedLines(seg.text);
			if (segWrapped <= remaining) {
				kept.unshift(seg);
				usedLines += segWrapped;
			} else {
				// Keep the trailing lines that fit inside the remaining viewport budget
				const tail: string[] = [];
				let tailWrapped = 0;
				for (let j = lines.length - 1; j >= 0; j--) {
					const ln = lines[j]!;
					const lnRows = Math.max(1, Math.ceil(ln.length / usableCols));
					if (tail.length > 0 && tailWrapped + lnRows > remaining) break;
					tail.unshift(ln);
					tailWrapped += lnRows;
				}
				kept.unshift({ type: 'text', text: tail.join('\n') });
				clipped = true;
				usedLines = maxLines;
				if (i > 0) clipped = true;
				break;
			}
		} else {
			const previewText =
				seg.type === 'tool-call'
					? `⚙ ${seg.toolName}(${seg.summary ?? ''})`
					: seg.type === 'tool-result'
						? `↳ ${seg.output}`
						: `ℹ ${seg.message}`;
			const segRows = countWrappedLines(previewText);
			if (usedLines + segRows > maxLines && kept.length > 0) {
				clipped = true;
				break;
			}
			kept.unshift(seg);
			usedLines += segRows;
		}
	}

	return { segments: kept, clipped };
}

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

		case 'notice':
			return (
				<Text key={index} color="gray" dimColor wrap="wrap">
					ℹ {seg.message}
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

function summarizeCompletedWork(segments: Segment[] | undefined): {
	label: string;
	toolsText: string;
	errorCount: number;
	errorLines: string[];
	notices: string[];
} | null {
	if (!segments || segments.length === 0) return null;
	const counts = new Map<string, number>();
	let toolTotal = 0;
	let errorCount = 0;
	const errorLines: string[] = [];
	const notices: string[] = [];

	for (const seg of segments) {
		if (seg.type === 'tool-call') {
			toolTotal++;
			const shortName = seg.toolName.startsWith('mcp__')
				? (seg.toolName.split('__').slice(-1)[0] ?? seg.toolName)
				: seg.toolName;
			counts.set(shortName, (counts.get(shortName) ?? 0) + 1);
		} else if (seg.type === 'tool-result' && seg.isError) {
			errorCount++;
			errorLines.push(`${seg.toolName}: ${seg.output.slice(0, 120)}`);
		} else if (seg.type === 'notice') {
			notices.push(seg.message);
		}
	}

	if (toolTotal === 0 && notices.length === 0) return null;

	const toolsText = [...counts.entries()]
		.slice(0, 6)
		.map(([name, c]) => (c > 1 ? `${name} ×${c}` : name))
		.join(', ');

	const label =
		toolTotal > 0
			? `Worked through ${toolTotal} step${toolTotal === 1 ? '' : 's'}`
			: `${notices.length} note${notices.length === 1 ? '' : 's'}`;

	return { label, toolsText, errorCount, errorLines, notices };
}

export function ResponseView({
	history,
	liveTurn,
	activePrompt,
	sessionKey,
}: ResponseViewProps) {
	const { stdout } = useStdout();
	const termRows = stdout?.rows ?? 28;
	const termCols = stdout?.columns ?? 100;
	// Reserve rows for PromptInput, ActivityIndicator, StatusBar, borders, and margins
	const maxLiveLines = Math.max(6, Math.min(20, termRows - 12));

	const isActive = activePrompt !== null || liveTurn.length > 0;
	const liveBounded = isActive
		? buildBoundedLiveSegments(liveTurn, maxLiveLines, termCols)
		: { segments: [], clipped: false };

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
								{(() => {
									const work = summarizeCompletedWork(turn.segments);
									if (!work) return null;
									return (
										<Box
											flexDirection="column"
											borderStyle="round"
											borderColor={work.errorCount > 0 ? 'red' : 'gray'}
											paddingX={1}
											marginBottom={1}
										>
											<Text color="gray" dimColor wrap="truncate-end">
												<Text color={BRAND.orangeBright}>▸ </Text>
												<Text color="white" bold>
													{work.label}
												</Text>
												{work.toolsText ? ` · ${work.toolsText}` : ''}
												{work.errorCount > 0 ? (
													<Text color="red">
														{` · ${work.errorCount} error${work.errorCount === 1 ? '' : 's'}`}
													</Text>
												) : null}
												{'  (/steps to expand)'}
											</Text>
											{work.notices.slice(0, 2).map((n, ni) => (
												<Text key={`n-${ni}`} color="gray" dimColor wrap="truncate-end">
													ℹ {n}
												</Text>
											))}
											{work.errorLines.slice(0, 2).map((e, ei) => (
												<Text key={`e-${ei}`} color="red" wrap="truncate-end">
													↳ {e}
												</Text>
											))}
										</Box>
									);
								})()}
								<MarkdownText text={turn.agentResponse} />
							</Box>

							<Text color="gray" dimColor>
								{formatTurnMeta(turn)}
							</Text>
						</Box>
					);
				}}
			</Static>

			{history.length === 0 && !isActive && (
				<Box paddingX={1}>
					<Text color="gray" dimColor>
						No conversation yet. Type a message below or run /help.
					</Text>
				</Box>
			)}

			{isActive && (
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
					{activePrompt !== null && (
						<Box flexDirection="row" gap={1} marginBottom={liveBounded.segments.length > 0 ? 1 : 0}>
							<Text color={BRAND.orangeBright} bold>
								You:
							</Text>
							<Text wrap="truncate-end">{activePrompt.replace(/\s+/g, ' ')}</Text>
						</Box>
					)}
					{liveBounded.segments.length > 0 && (
						<Box flexDirection="column">
							<Text color={BRAND.blueBright} bold>
								Astra:
							</Text>
							{liveBounded.clipped && (
								<Text color="gray" dimColor>
									… (streaming — full response appears cleanly when complete)
								</Text>
							)}
							{liveBounded.segments.map((seg, i) =>
								renderSegment(seg, i, i === liveBounded.segments.length - 1),
							)}
						</Box>
					)}
				</Box>
			)}
		</Box>
	);
}
