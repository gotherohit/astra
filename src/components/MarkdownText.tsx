import { Fragment } from 'react';
import { Box, Text } from 'ink';

interface MarkdownTextProps {
	text: string;
	showCursor?: boolean;
}

type Block =
	| { kind: 'code'; lang: string; content: string }
	| { kind: 'text'; lines: string[] };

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

	for (const line of lines) {
		const fenceMatch = /^```(\S*)\s*$/.exec(line);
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
		} else if (inCode) {
			codeLines.push(line);
		} else {
			textLines.push(line);
		}
	}

	if (inCode) {
		blocks.push({ kind: 'code', lang: codeLang, content: codeLines.join('\n') });
	} else {
		flushText();
	}

	return blocks;
}

function renderInline(line: string, suffix: string = '') {
	// Tokenize **bold** and `inline code`
	const regex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
	const parts = line.split(regex);
	return (
		<>
			{parts.map((part, idx) => {
				if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
					return (
						<Text key={idx} bold>
							{part.slice(2, -2)}
						</Text>
					);
				}
				if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
					return (
						<Text key={idx} color="yellow">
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
							borderStyle="single"
							borderColor="gray"
							paddingX={1}
							marginY={0}
						>
							{block.lang !== '' && (
								<Text color="cyan" dimColor>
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

				return (
					<Box key={bIdx} flexDirection="column">
						{block.lines.map((line, lIdx) => {
							const isLastLine = isLastBlock && lIdx === block.lines.length - 1;
							const cursor = showCursor && isLastLine ? '▌' : '';
							const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line);
							if (headingMatch) {
								return (
									<Text key={lIdx} bold color="cyan" wrap="wrap">
										{headingMatch[2]}
										{cursor}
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
