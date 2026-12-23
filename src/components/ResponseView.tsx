import { Box, Static, Text, useStdout } from 'ink';
import type { ConversationTurn, Segment } from '../agent/types.js';
import { useRef } from 'react';
import { Header } from './Header.js';
import { getNoticeStyle } from '../agent/notices.js';
import { clipLiveSegments } from './livePreview.js';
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

/** The answer of a slash command: quieter than the conversation, which it is not part of. */
function CommandReply({ turn, isLine }: { turn: ConversationTurn; isLine: boolean }) {
	if (isLine) {
		return (
			<Box paddingLeft={1} marginBottom={1} gap={1}>
				<Text color={BRAND.orange}>•</Text>
				<Box flexShrink={0}>
					<Text color="gray">{turn.userPrompt}</Text>
				</Box>
				<Text color="gray" dimColor wrap="wrap">
					{turn.agentResponse.replaceAll('`', '')}
				</Text>
			</Box>
		);
	}
	return (
		<Box flexDirection="column" borderStyle="round" borderColor="gray" borderDimColor paddingX={1} marginBottom={1}>
			<Text color={BRAND.orange}>{turn.userPrompt}</Text>
			<MarkdownText text={turn.agentResponse} />
		</Box>
	);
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
	// Rows for the prompt, activity line, status bar, headings and margins around the preview.
	const maxLiveRows = Math.max(5, termRows - 17);

	const isActive = activePrompt !== null || liveTurn.length > 0;
	const live = clipLiveSegments(liveTurn, maxLiveRows, termCols);

	// <Static> prints items by position, so this list may only grow. The history can shrink
	// (older turns get summarized), which would otherwise hide the next answer.
	const printed = useRef<{ sessionKey: number; items: StaticItem[] } | null>(null);
	if (printed.current?.sessionKey !== sessionKey) {
		printed.current = { sessionKey, items: [{ kind: 'header', id: `header-${sessionKey}` }] };
	}
	const known = new Set(printed.current.items.map((item) => item.id));
	const added = history.filter((turn) => !known.has(turn.id));
	if (added.length > 0) {
		printed.current.items = [
			...printed.current.items,
			...added.map((turn): StaticItem => ({ kind: 'turn', id: turn.id, turn })),
		];
	}
	const staticItems = printed.current.items;

	return (
		<Box flexDirection="column">
			{/* Static prints header + completed turns once to scrollback in natural top-to-bottom order */}
			<Static key={sessionKey} items={staticItems}>
				{(item) => {
					if (item.kind === 'header') {
						return <Header key={item.id} />;
					}
					const { turn } = item;
					const noticeStyle = getNoticeStyle(turn);
					if (noticeStyle === 'line' || noticeStyle === 'card') {
						return <CommandReply key={turn.id} turn={turn} isLine={noticeStyle === 'line'} />;
					}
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
						<Box flexDirection="row" gap={1} marginBottom={live.segments.length > 0 ? 1 : 0}>
							<Text color={BRAND.orangeBright} bold>
								You:
							</Text>
							<Text wrap="truncate-end">{activePrompt.replace(/\s+/g, ' ')}</Text>
						</Box>
					)}
					{live.segments.length > 0 && (
						<Box flexDirection="column">
							<Text color={BRAND.blueBright} bold>
								Astra:
							</Text>
							{live.clipped && (
								<Text color="gray" dimColor>
									… (showing the latest lines; the full answer appears when it is complete)
								</Text>
							)}
							{/* A fixed height once clipped, so the screen scrolls smoothly instead of jumping. */}
							<Box
								flexDirection="column"
								justifyContent="flex-end"
								overflowY="hidden"
								{...(live.clipped ? { height: maxLiveRows } : {})}
							>
								<Box flexDirection="column" flexShrink={0}>
									{live.segments.map((seg, i) =>
										renderSegment(seg, i, i === live.segments.length - 1),
									)}
								</Box>
							</Box>
						</Box>
					)}
				</Box>
			)}
		</Box>
	);
}
