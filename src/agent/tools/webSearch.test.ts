import { describe, expect, it } from 'vitest';
import {
	formatSearchResults,
	parseDuckDuckGoHtml,
	unwrapDuckDuckGoUrl,
} from './webSearch.js';

describe('web_search tool — DDG parsing & formatting', () => {
	it('unwraps DuckDuckGo redirect links into clean target URLs', () => {
		const wrapped =
			'//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen%2Fdocs&rut=abc123';
		expect(unwrapDuckDuckGoUrl(wrapped)).toBe('https://nodejs.org/en/docs');
		expect(unwrapDuckDuckGoUrl('https://example.com/a')).toBe('https://example.com/a');
	});

	it('parses titles, URLs, and snippets from DuckDuckGo HTML', () => {
		const sampleHtml = `
			<div class="result">
				<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fvitest.dev%2Fguide%2F">Vitest &amp; Guide</a>
				<a class="result__snippet">Fast <b>unit testing</b> framework powered by Vite.</a>
			</div>
			<div class="result">
				<a rel="nofollow" class="result__a" href="https://typescriptlang.org/docs/">TypeScript Docs</a>
				<div class="result__snippet">Official TypeScript handbook &amp; reference.</div>
			</div>
		`;

		const items = parseDuckDuckGoHtml(sampleHtml, 5);
		expect(items).toHaveLength(2);
		expect(items[0]).toEqual({
			title: 'Vitest & Guide',
			url: 'https://vitest.dev/guide/',
			snippet: 'Fast unit testing framework powered by Vite.',
		});
		expect(items[1]).toEqual({
			title: 'TypeScript Docs',
			url: 'https://typescriptlang.org/docs/',
			snippet: 'Official TypeScript handbook & reference.',
		});
	});

	it('formats search results concisely with web_fetch hint', () => {
		const out = formatSearchResults('vitest', 'duckduckgo', [
			{ title: 'Vitest', url: 'https://vitest.dev', snippet: 'Next gen testing.' },
		]);
		expect(out).toContain('1. Vitest');
		expect(out).toContain('URL: https://vitest.dev');
		expect(out).toContain('web_fetch');
	});
});
