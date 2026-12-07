export const BRAND = {
	orange: '#F26522',
	orangeBright: '#F97316',
	orangeDark: '#9A3412',
	orangePin: '#FDBA74',
	blue: '#1E88E5',
	blueBright: '#38BDF8',
	blueDark: '#075985',
	bluePin: '#7DD3FC',
	youtubeRed: '#EF4444',
	white: '#F8FAFC',
	muted: '#94A3B8',
} as const;

/**
 * 26x16 pixel-art rendition of the MORE channel split-brain neural emblem:
 * - Left hemisphere: warm orange neural network + circuit traces
 * - Right hemisphere: electric blue neural network + circuit traces
 * - Center: signature white neural swoosh sweeping bottom-left to upper-right
 *
 * Rendered via Unicode half-blocks (2 vertical pixels per terminal row -> 26x8 cells).
 */
export const MORE_BRAIN_GRID: readonly string[] = [
	'........oooo..bbbb........',
	'......ooOdoO..BnbBbb......',
	'.....oOodOOo..bBBnbBb.....',
	'....oOOoOOdO..BnBBbBBb....',
	'.coooOOdOOOO..BBBnbBBbbbk.',
	'....oOOOdOOo..BnBBWWWWWb..',
	'coooOOoOOOOO..BBWWbBBbbbk.',
	'....oOOdOOOO.WWbBBnBBb....',
	'....oOOOOOoOWWBbBBbBBb....',
	'..cooOOdOOOWW.BnBBnBBbbk..',
	'....oOOoOWWW..BBbBBnBb....',
	'.coooOOWWdoO..BnBBbBBb....',
	'...WWWOOdOOo..bBBnBBb.....',
	'.....oOOoOOo..BnbBBb......',
	'......ooOdOo..BnBbb.......',
	'........ooo....bbb........',
];

const PIXEL_PALETTE: Record<string, string | null> = {
	'.': null,
	O: BRAND.orange,
	o: BRAND.orangeBright,
	d: BRAND.orangeDark,
	c: BRAND.orangePin,
	B: BRAND.blue,
	b: BRAND.blueBright,
	n: BRAND.blueDark,
	k: BRAND.bluePin,
	W: BRAND.white,
};

export interface HalfBlockSpan {
	text: string;
	fg?: string;
	bg?: string;
}

/**
 * Converts a pixel grid (even number of rows) into terminal rows of merged
 * Unicode half-block spans (`▀`, `▄`, `█`, or space).
 */
export function buildHalfBlockRows(
	grid: readonly string[] = MORE_BRAIN_GRID,
	palette: Record<string, string | null> = PIXEL_PALETTE,
): HalfBlockSpan[][] {
	const rows: HalfBlockSpan[][] = [];

	for (let r = 0; r < grid.length; r += 2) {
		const topRow = grid[r] ?? '';
		const botRow = grid[r + 1] ?? '';
		const width = Math.max(topRow.length, botRow.length);
		const spans: HalfBlockSpan[] = [];

		for (let c = 0; c < width; c++) {
			const top = palette[topRow[c] ?? '.'] ?? null;
			const bot = palette[botRow[c] ?? '.'] ?? null;

			let char = ' ';
			let fg: string | undefined;
			let bg: string | undefined;

			if (top !== null && bot !== null) {
				if (top === bot) {
					char = '█';
					fg = top;
				} else {
					char = '▀';
					fg = top;
					bg = bot;
				}
			} else if (top !== null) {
				char = '▀';
				fg = top;
			} else if (bot !== null) {
				char = '▄';
				fg = bot;
			}

			const prev = spans[spans.length - 1];
			if (prev !== undefined && prev.fg === fg && prev.bg === bg) {
				prev.text += char;
			} else {
				spans.push({ text: char, ...(fg ? { fg } : {}), ...(bg ? { bg } : {}) });
			}
		}

		rows.push(spans);
	}

	return rows;
}
