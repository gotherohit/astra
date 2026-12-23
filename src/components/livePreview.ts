import type { Segment } from '../agent/types.js';

/** ``` with an optional language, also when indented inside a list. */
export const FENCE_RE = /^\s*```(\S*)\s*$/;

/** Rows one line takes, counting East Asian characters and emoji as two columns. */
function wrappedRows(line: string, columns: number): number {
	const wide = line.match(/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60]/g);
	return Math.max(1, Math.ceil((line.length + (wide?.length ?? 0)) / columns));
}

interface MeasuredLine {
	text: string;
	rows: number;
	/** The opening fence this line is under, so a cut-off block can be opened again. */
	fence: string | null;
}

function measureMarkdown(text: string, columns: number): MeasuredLine[] {
	let fence: string | null = null;
	return text.split('\n').map((line) => {
		const match = FENCE_RE.exec(line);
		if (match) {
			const measured = { text: line, rows: fence === null && match[1] ? 2 : 1, fence };
			fence = fence === null ? line.trim() : null;
			return measured;
		}
		// Empty lines take no row in normal text, but do inside a code block.
		return { text: line, rows: line === '' && fence === null ? 0 : wrappedRows(line, columns), fence };
	});
}

const describe = (seg: Exclude<Segment, { type: 'text' }>): string =>
	seg.type === 'tool-call'
		? `⚙ ${seg.toolName}(${seg.summary ?? JSON.stringify(seg.input)})`
		: seg.type === 'tool-result'
			? `↳ ${seg.output}`
			: `ℹ ${seg.message}`;

/**
 * The end of a running answer. The live area must stay smaller than the terminal, so only
 * the newest lines are shown; the whole answer is printed when it is complete. Returns
 * more than `maxRows` when clipped, so the caller can always fill its fixed height.
 */
export function clipLiveSegments(
	segments: Segment[],
	maxRows: number,
	terminalColumns: number,
): { segments: Segment[]; clipped: boolean } {
	const columns = Math.max(20, terminalColumns - 8);
	const measured = segments.map((seg) => ({
		seg,
		lines:
			seg.type === 'text'
				? measureMarkdown(seg.text, columns)
				: describe(seg).split('\n').map((text) => ({ text, rows: wrappedRows(text, columns), fence: null })),
	}));
	const rowsOf = (lines: MeasuredLine[]) => lines.reduce((sum, line) => sum + line.rows, 0);
	if (measured.reduce((sum, m) => sum + rowsOf(m.lines), 0) <= maxRows) {
		return { segments, clipped: false };
	}

	const kept: Segment[] = [];
	let budget = maxRows * 2;
	for (let i = measured.length - 1; i >= 0 && budget > 0; i--) {
		const { seg, lines } = measured[i]!;
		const rows = rowsOf(lines);
		if (seg.type !== 'text' || rows <= budget) {
			kept.unshift(seg);
			budget -= rows;
			continue;
		}
		let start = lines.length;
		while (start > 0 && budget > 0) budget -= lines[--start]!.rows;
		const tail = lines.slice(start).map((line) => line.text);
		const fence = lines[start]!.fence;
		kept.unshift({ type: 'text', text: [...(fence === null ? [] : [fence]), ...tail].join('\n') });
	}
	return { segments: kept, clipped: true };
}
