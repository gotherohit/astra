import { stripVTControlCharacters } from 'node:util';

/**
 * Keeps Ink's live area (prompt and status bar) on the last rows of the terminal.
 *
 * Ink redraws that area from wherever its top happens to be, so whenever it gets shorter
 * (a reply finishes, a menu closes) the prompt jumps up and leaves empty rows below. This
 * wraps stdout and makes the live area fill the rest of the screen instead: the UI marks
 * one row with `SPACER`, and that row grows to take up whatever is free. Finished turns
 * still go to the normal scrollback.
 */

/** A row holding this private-use character becomes the flexible empty space. */
export const SPACER = '\uE000';

const ESC = '\u001B[';
/** What Ink writes to remove its previous frame: ansi-escapes' `eraseLines(n)`. */
const ERASE_PREFIX = /^(?:\u001B\[2K(?:\u001B\[1A)?)+\u001B\[G/;
const CLEAR_SCREEN = `${ESC}2J`;

const countOf = (text: string, part: string): number => text.split(part).length - 1;
const eraseUp = (count: number): string => `${`${ESC}2K${ESC}1A`.repeat(count)}${ESC}2K${ESC}G`;

/** Rewrites only the rows that differ, so an animated spinner does not flicker the screen. */
function redrawChanged(previous: string[], next: string[]): string {
	let out = '';
	let row = next.length; // the cursor waits on the row below the area
	next.forEach((line, i) => {
		if (line === previous[i]) return;
		const move = i - row;
		out += `${move < 0 ? `${ESC}${-move}A` : move > 0 ? `${ESC}${move}B` : ''}${ESC}G${ESC}2K${line}`;
		row = i;
	});
	return row === next.length ? '' : `${out}${ESC}${next.length - row}B${ESC}G`;
}

export function createBottomPinnedStdout(stream: NodeJS.WriteStream): NodeJS.WriteStream {
	if (!stream.isTTY) return stream;

	const rows = () => stream.rows || 24;
	let columns = stream.columns;
	/** Rows from the cursor to the bottom of the screen, counting the cursor's own row. */
	let below = rows();
	/** The rows of the live area as they are on screen now. */
	let area: string[] = [];
	/** The live area without its empty space. */
	let content: string[] = [];
	/** Ink erases its frame, then prints finished turns, then draws the frame again. */
	let isPrintingPermanent = false;

	const advance = (count: number) => {
		below = Math.max(1, below - count);
	};
	const eraseArea = (fallback: number): string => {
		const height = area.length || fallback;
		area = [];
		below = Math.min(rows(), below + height);
		return eraseUp(height);
	};

	const drawFrame = (text: string, isRedraw: boolean, erasedRows: number): string => {
		const lines = text.replace(/\n$/, '').split('\n');
		const marked = lines.findIndex((line) => line.includes(SPACER));
		const spacerAt = Math.max(0, marked);
		if (marked >= 0) lines.splice(marked, 1);
		content = lines;

		const previous = area;
		const erase = isRedraw ? eraseArea(erasedRows) : '';
		const free = Math.max(0, below - 1 - lines.length);
		const next = [...lines.slice(0, spacerAt), ...Array<string>(free).fill(''), ...lines.slice(spacerAt)];
		area = next;
		advance(next.length);
		return isRedraw && previous.length === next.length
			? redrawChanged(previous, next)
			: `${erase}${next.join('\n')}\n`;
	};

	const translate = (data: string): string => {
		if (data.includes(CLEAR_SCREEN)) {
			below = rows();
			area = [];
			isPrintingPermanent = false;
			advance(countOf(data, '\n'));
			return data.replace(SPACER, ' ');
		}
		const erase = ERASE_PREFIX.exec(data)?.[0] ?? '';
		const text = data.slice(erase.length);
		const erasedRows = countOf(erase, `${ESC}1A`);

		if (text === '') {
			isPrintingPermanent = true;
			return erase === '' ? '' : eraseArea(erasedRows);
		}
		// Frames and finished turns end with a line break; anything else is a control code,
		// such as hiding the cursor, and does not change what is on screen.
		if (erase === '' && !text.endsWith('\n')) return data;
		if (isPrintingPermanent && erase === '') {
			isPrintingPermanent = false;
			advance(countOf(text, '\n'));
			return text;
		}
		isPrintingPermanent = false;
		return drawFrame(text, erase !== '', erasedRows);
	};

	// The terminal may add rows below the prompt when the window grows, so move back down.
	stream.on('resize', () => {
		if (area.length === 0) return;
		const width = stream.columns;
		// Rows that no longer fit are wrapped by the terminal and take up more than one.
		const height = area.reduce(
			(sum, line) => sum + Math.max(1, Math.ceil(stripVTControlCharacters(line).length / width)),
			0,
		);
		const isSameWidth = width === columns;
		columns = width;
		// Ink redraws by itself when the width changes; until then the rows stay empty.
		area = isSameWidth ? content : content.map(() => '');
		below = 1;
		stream.write(`${eraseUp(height)}${ESC}${rows()};1H${ESC}${area.length}A${area.join('\n')}\n`);
	});

	const write = (chunk: string | Uint8Array, ...rest: unknown[]): boolean =>
		(stream.write as (...args: unknown[]) => boolean).call(
			stream,
			typeof chunk === 'string' ? translate(chunk) : chunk,
			...rest,
		);

	return new Proxy(stream, {
		get(target, key) {
			if (key === 'write') return write;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
}
