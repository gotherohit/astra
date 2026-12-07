import { describe, test, expect } from 'vitest';
import { BRAND, MORE_BRAIN_GRID, buildHalfBlockRows } from './brand.js';

describe('MORE brand pixel art', () => {
	test('MORE_BRAIN_GRID has even row count and uniform row widths', () => {
		expect(MORE_BRAIN_GRID.length % 2).toBe(0);
		const width = MORE_BRAIN_GRID[0]?.length ?? 0;
		expect(width).toBeGreaterThan(0);
		for (const row of MORE_BRAIN_GRID) {
			expect(row.length).toBe(width);
		}
	});

	test('buildHalfBlockRows compresses vertical pairs into half-block spans with MORE colors', () => {
		const rows = buildHalfBlockRows();
		expect(rows.length).toBe(MORE_BRAIN_GRID.length / 2);

		const colorsUsed = new Set<string>();
		for (const row of rows) {
			for (const span of row) {
				if (span.fg) colorsUsed.add(span.fg);
				if (span.bg) colorsUsed.add(span.bg);
			}
		}
		expect(colorsUsed.has(BRAND.orange)).toBe(true);
		expect(colorsUsed.has(BRAND.blue)).toBe(true);
		expect(colorsUsed.has(BRAND.white)).toBe(true);
	});
});
