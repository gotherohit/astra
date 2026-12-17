import { z } from 'zod';
import {
	formatSnapshot,
	getSharedBrowserSession,
} from '../browser/BrowserSession.js';
import type { AstraTool, RichToolOutput } from './index.js';

const browserInputSchema = z.object({
	action: z
		.enum([
			'navigate',
			'snapshot',
			'click',
			'type',
			'press',
			'select',
			'scroll',
			'wait',
			'screenshot',
			'back',
			'forward',
			'tabs',
			'evaluate',
			'close',
		])
		.describe('Browser action to execute.'),
	url: z.string().optional().describe('Target http/https URL (for navigate).'),
	ref: z
		.string()
		.optional()
		.describe('Element reference from the latest snapshot, e.g. "e3" (for click/type/select).'),
	selector: z
		.string()
		.optional()
		.describe('Optional CSS selector fallback (for click/type/select).'),
	text: z
		.string()
		.optional()
		.describe('Visible text target for click, OR text to type (when action="type").'),
	value: z
		.string()
		.optional()
		.describe('Text to enter (for type) or option value (for select).'),
	key: z
		.string()
		.optional()
		.describe('Keyboard key for press, e.g. "Enter", "Escape", "Tab", "Control+a".'),
	x: z.number().optional().describe('Viewport X coordinate (optional coordinate click).'),
	y: z.number().optional().describe('Viewport Y coordinate (optional coordinate click).'),
	direction: z
		.enum(['up', 'down', 'top', 'bottom'])
		.optional()
		.describe('Scroll direction (for scroll).'),
	amount: z.number().int().positive().optional().describe('Scroll pixels (default 600).'),
	ms: z.number().int().positive().optional().describe('Wait duration in milliseconds (default 1000).'),
	submit: z.boolean().optional().describe('Press Enter after typing (for type).'),
	clear: z.boolean().optional().describe('Clear existing field text before typing (default true).'),
	fullPage: z.boolean().optional().describe('Capture full scrollable page (for screenshot).'),
	headless: z
		.boolean()
		.optional()
		.describe('Launch browser headless (default false so user can watch/assist).'),
	tabAction: z.enum(['list', 'new', 'switch', 'close']).optional().describe('Sub-action for tabs.'),
	tabIndex: z.number().int().nonnegative().optional().describe('0-based tab index for switch/close.'),
	expression: z.string().optional().describe('JavaScript expression to evaluate in page (for evaluate).'),
});

export type BrowserToolInput = z.infer<typeof browserInputSchema>;

export const browserTool: AstraTool<BrowserToolInput> = {
	name: 'browser',
	description:
		'Control a persistent local Chromium/Chrome/Edge browser session to navigate live websites, ' +
		'inspect interactive elements via `snapshot` (returns numbered refs like [e1], [e2] + page text), ' +
		'click, type, scroll, manage tabs, and capture visual `screenshot`s (returned directly as images ' +
		'so you can see the page). Prefer `snapshot` before `screenshot` to save tokens.',
	inputSchema: browserInputSchema,
	readOnly: false,
	parallelSafe: false,
	requiresPermission: true,

	describeCall(input) {
		switch (input.action) {
			case 'navigate':
				return `navigate ${input.url ?? ''}`.trim();
			case 'click':
				return `click ${input.ref ?? input.selector ?? input.text ?? `(${input.x},${input.y})`}`;
			case 'type':
				return `type into ${input.ref ?? input.selector ?? 'field'}`;
			case 'press':
				return `press ${input.key ?? ''}`.trim();
			case 'select':
				return `select "${input.value ?? ''}" in ${input.ref ?? input.selector ?? 'select'}`;
			case 'scroll':
				return `scroll ${input.direction ?? 'down'}`;
			case 'screenshot':
				return input.fullPage ? 'screenshot (full page)' : 'screenshot';
			case 'tabs':
				return `tabs ${input.tabAction ?? 'list'}`;
			case 'evaluate':
				return `evaluate ${(input.expression ?? '').slice(0, 60)}`;
			default:
				return input.action;
		}
	},

	async run(input): Promise<string | RichToolOutput> {
		const session = getSharedBrowserSession();

		switch (input.action) {
			case 'navigate': {
				if (!input.url) return 'Error: "url" is required for browser navigate.';
				const snap = await session.navigate(input.url, { headless: input.headless });
				return formatSnapshot(snap);
			}
			case 'snapshot': {
				const snap = await session.snapshot();
				return formatSnapshot(snap);
			}
			case 'click': {
				const snap = await session.click({
					ref: input.ref,
					selector: input.selector,
					text: input.text,
					x: input.x,
					y: input.y,
				});
				return formatSnapshot(snap);
			}
			case 'type': {
				const textToType = input.value ?? input.text;
				if (textToType === undefined) {
					return 'Error: "value" (or "text") is required for browser type.';
				}
				const snap = await session.type(
					{ ref: input.ref, selector: input.selector },
					textToType,
					{ submit: input.submit, clear: input.clear },
				);
				return formatSnapshot(snap);
			}
			case 'press': {
				if (!input.key) return 'Error: "key" is required for browser press.';
				const snap = await session.press(input.key);
				return formatSnapshot(snap);
			}
			case 'select': {
				if (input.value === undefined) return 'Error: "value" is required for browser select.';
				const snap = await session.select({ ref: input.ref, selector: input.selector }, input.value);
				return formatSnapshot(snap);
			}
			case 'scroll': {
				const snap = await session.scroll(input.direction ?? 'down', input.amount ?? 600);
				return formatSnapshot(snap);
			}
			case 'wait':
				return session.wait(input.ms ?? 1000);
			case 'back':
				return formatSnapshot(await session.back());
			case 'forward':
				return formatSnapshot(await session.forward());
			case 'tabs':
				return session.tabs(input.tabAction, input.tabIndex);
			case 'evaluate': {
				if (!input.expression) return 'Error: "expression" is required for browser evaluate.';
				return session.evaluate(input.expression);
			}
			case 'screenshot': {
				const shot = await session.screenshot(input.fullPage ?? false);
				return {
					text: `Captured browser screenshot (${shot.width}x${shot.height}) of "${shot.title || shot.url}" (${shot.url}). Saved: ${shot.savedPath}`,
					images: [
						{
							base64: shot.base64,
							mediaType: shot.mediaType,
							caption: shot.title || shot.url,
						},
					],
				};
			}
			case 'close': {
				await session.close();
				return 'Browser session closed.';
			}
		}
	},
};
