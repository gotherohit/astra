import { Fragment } from 'react';
import { Box, Text } from 'ink';
import { FENCE_RE } from './livePreview.js';
import { BRAND } from '../theme/brand.js';

interface MarkdownTextProps {
	text: string;
	showCursor?: boolean;
}

type Block =
	| { kind: 'code'; lang: string; content: string }
	| { kind: 'table'; headers: string[]; rows: string[][] }
	| { kind: 'text'; lines: string[] };

const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function splitTableRow(row: string): string[] {
	return row
		.trim()
		.replace(/^\||\|$/g, '')
		.split('|')
		.map((c) => c.trim());
}

function splitBlocks(text: string): Block[] {
	const lines = text.replace(/\r/g, '').split('\n');
	const blocks: Block[] = [];
	let inCode = false;
	let codeLang = '';
	let codeLines: string[] = [];
	let textLines: string[] = [];

	const flushText = () => {
		if (textLines.length > 0) {
			blocks.push({ kind: 'text', lines: textLines });
			textLines = [];
		}
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? '';
		const fenceMatch = FENCE_RE.exec(line);
		if (fenceMatch) {
			if (!inCode) {
				flushText();
				inCode = true;
				codeLang = fenceMatch[1] ?? '';
				codeLines = [];
			} else {
				blocks.push({ kind: 'code', lang: codeLang, content: codeLines.join('\n') });
				inCode = false;
				codeLang = '';
				codeLines = [];
			}
			continue;
		}
		if (inCode) {
			codeLines.push(line);
			continue;
		}

		// Detect GFM tables
		const nextLine = lines[i + 1];
		if (line.includes('|') && nextLine !== undefined && TABLE_SEP_RE.test(nextLine)) {
			flushText();
			const headers = splitTableRow(line);
			i++; // skip separator row
			const rows: string[][] = [];
			while (
				i + 1 < lines.length &&
				(lines[i + 1] ?? '').includes('|') &&
				(lines[i + 1] ?? '').trim() !== ''
			) {
				rows.push(splitTableRow(lines[++i] ?? ''));
			}
			blocks.push({ kind: 'table', headers, rows });
			continue;
		}

		textLines.push(line);
	}

	if (inCode) {
		blocks.push({ kind: 'code', lang: codeLang, content: codeLines.join('\n') });
	} else {
		flushText();
	}

	return blocks;
}

function renderInline(line: string, suffix: string = '') {
	// Tokenize inline `code`, [links](url), **bold**, ~~strike~~, and *italic*
	const regex =
		/(`[^`\n]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*)/g;
	const parts = line.split(regex);
	return (
		<>
			{parts.map((part, idx) => {
				if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
					return (
						<Text key={idx} color="yellow">
							{part.slice(1, -1)}
						</Text>
					);
				}
				const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(part);
				if (linkMatch) {
					return (
						<Fragment key={idx}>
							<Text color={BRAND.blueBright} underline>
								{linkMatch[1]}
							</Text>
							<Text color="gray" dimColor>
								{` (${linkMatch[2]})`}
							</Text>
						</Fragment>
					);
				}
				if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
					return (
						<Text key={idx} bold>
							{part.slice(2, -2)}
						</Text>
					);
				}
				if (part.startsWith('~~') && part.endsWith('~~') && part.length > 4) {
					return (
						<Text key={idx} strikethrough dimColor>
							{part.slice(2, -2)}
						</Text>
					);
				}
				if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
					return (
						<Text key={idx} italic>
							{part.slice(1, -1)}
						</Text>
					);
				}
				return <Fragment key={idx}>{part}</Fragment>;
			})}
			{suffix}
		</>
	);
}

function formatTableLines(headers: string[], rows: string[][]): { headerLine: string; sepLine: string; bodyLines: string[] } {
	const stripMd = (s: string) => s.replace(/`|\*\*|~~/g, '');
	const colCount = Math.max(headers.length, ...rows.map((r) => r.length));
	const widths = Array.from({ length: colCount }, (_, ci) => {
		const hLen = stripMd(headers[ci] ?? '').length;
		const rMax = rows.reduce((m, r) => Math.max(m, stripMd(r[ci] ?? '').length), 0);
		return Math.min(34, Math.max(3, hLen, rMax));
	});

	const padCell = (raw: string, w: number) => {
		const clean = stripMd(raw);
		if (clean.length > w) return `${clean.slice(0, Math.max(1, w - 1))}…`;
		return clean.padEnd(w, ' ');
	};

	const headerLine = widths.map((w, ci) => padCell(headers[ci] ?? '', w)).join(' │ ');
	const sepLine = widths.map((w) => '─'.repeat(w)).join('─┼─');
	const bodyLines = rows.map((r) => widths.map((w, ci) => padCell(r[ci] ?? '', w)).join(' │ '));
	return { headerLine, sepLine, bodyLines };
}

export function MarkdownText({ text, showCursor = false }: MarkdownTextProps) {
	const blocks = splitBlocks(text);
	if (blocks.length === 0) {
		return <Text>{showCursor ? '▌' : ''}</Text>;
	}

	return (
		<Box flexDirection="column">
			{blocks.map((block, bIdx) => {
				const isLastBlock = bIdx === blocks.length - 1;
				if (block.kind === 'code') {
					return (
						<Box
							key={bIdx}
							flexDirection="column"
							borderStyle="round"
							borderColor="gray"
							paddingX={1}
							marginY={0}
						>
							{block.lang !== '' && (
								<Text color={BRAND.blueBright} dimColor>
									{block.lang}
								</Text>
							)}
							<Text color="white" wrap="wrap">
								{block.content}
								{showCursor && isLastBlock ? '▌' : ''}
							</Text>
						</Box>
					);
				}

				if (block.kind === 'table') {
					const { headerLine, sepLine, bodyLines } = formatTableLines(block.headers, block.rows);
					return (
						<Box key={bIdx} flexDirection="column" marginY={0} paddingLeft={1}>
							<Text bold color={BRAND.blueBright} wrap="truncate-end">
								{headerLine}
							</Text>
							<Text color="gray" dimColor wrap="truncate-end">
								{sepLine}
							</Text>
							{bodyLines.map((rowStr, ri) => (
								<Text key={ri} wrap="truncate-end">
									{rowStr}
								</Text>
							))}
						</Box>
					);
				}

				return (
					<Box key={bIdx} flexDirection="column">
						{block.lines.map((line, lIdx) => {
							const isLastLine = isLastBlock && lIdx === block.lines.length - 1;
							const cursor = showCursor && isLastLine ? '▌' : '';

							if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
								return (
									<Text key={lIdx} color="gray" dimColor>
										{'─'.repeat(42)}
									</Text>
								);
							}

							const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
							if (headingMatch) {
								const level = headingMatch[1]?.length ?? 1;
								const hColor =
									level === 1
										? BRAND.blueBright
										: level === 2
											? 'cyan'
											: level === 3
												? 'white'
												: 'gray';
								return (
									<Text key={lIdx} bold color={hColor} underline={level === 1} wrap="wrap">
										{headingMatch[2]}
										{cursor}
									</Text>
								);
							}

							const bqMatch = /^>\s?(.*)$/.exec(line);
							if (bqMatch) {
								const inner = bqMatch[1] ?? '';
								const alertMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(inner.trim());
								if (alertMatch) {
									const kind = alertMatch[1]!.toUpperCase();
									const alertColor =
										kind === 'WARNING' || kind === 'CAUTION'
											? 'yellow'
											: kind === 'TIP'
												? 'green'
												: BRAND.blueBright;
									return (
										<Text key={lIdx} bold color={alertColor}>
											│ {kind}
										</Text>
									);
								}
								return (
									<Text key={lIdx} color="gray" wrap="wrap">
										<Text color={BRAND.blue}>│ </Text>
										{renderInline(inner, cursor)}
									</Text>
								);
							}

							const taskMatch = /^(\s*)[-*+]\s+\[( |x|X)\]\s+(.*)$/.exec(line);
							if (taskMatch) {
								const indent = ' '.repeat(Math.min(6, taskMatch[1]?.length ?? 0));
								const checked = (taskMatch[2] ?? '').toLowerCase() === 'x';
								return (
									<Text key={lIdx} wrap="wrap">
										{indent}
										<Text color={checked ? 'green' : 'gray'} bold={checked}>
											{checked ? '[✓] ' : '[ ] '}
										</Text>
										<Text dimColor={checked}>{renderInline(taskMatch[3] ?? '', cursor)}</Text>
									</Text>
								);
							}

							const ulMatch = /^(\s*)[-*+]\s+(.*)$/.exec(line);
							if (ulMatch) {
								const indent = ' '.repeat(Math.min(6, ulMatch[1]?.length ?? 0));
								return (
									<Text key={lIdx} wrap="wrap">
										{indent}
										<Text color={BRAND.orangeBright}>• </Text>
										{renderInline(ulMatch[2] ?? '', cursor)}
									</Text>
								);
							}

							const olMatch = /^(\s*)(\d+\.)\s+(.*)$/.exec(line);
							if (olMatch) {
								const indent = ' '.repeat(Math.min(6, olMatch[1]?.length ?? 0));
								return (
									<Text key={lIdx} wrap="wrap">
										{indent}
										<Text color={BRAND.blueBright}>{olMatch[2]} </Text>
										{renderInline(olMatch[3] ?? '', cursor)}
									</Text>
								);
							}

							return (
								<Text key={lIdx} wrap="wrap">
									{renderInline(line, cursor)}
								</Text>
							);
						})}
					</Box>
				);
			})}
		</Box>
	);
}
