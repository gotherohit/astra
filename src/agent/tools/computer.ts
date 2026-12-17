import { z } from 'zod';
import {
	captureDesktopScreenshot,
	desktopDrag,
	desktopMouseAction,
	desktopPressKey,
	desktopScroll,
	desktopTypeText,
	focusDesktopWindow,
	listDesktopWindows,
} from '../computer/DesktopDriver.js';
import type { AstraTool, RichToolOutput } from './index.js';

const computerInputSchema = z.object({
	action: z
		.enum([
			'screenshot',
			'click',
			'double_click',
			'right_click',
			'move',
			'drag',
			'type',
			'key',
			'scroll',
			'list_windows',
			'focus_window',
		])
		.describe('Desktop computer-use action.'),
	x: z
		.number()
		.optional()
		.describe('X coordinate in the latest screenshot pixel space (for click/move/drag start).'),
	y: z
		.number()
		.optional()
		.describe('Y coordinate in the latest screenshot pixel space (for click/move/drag start).'),
	toX: z.number().optional().describe('Destination X coordinate (for drag).'),
	toY: z.number().optional().describe('Destination Y coordinate (for drag).'),
	text: z.string().optional().describe('Text to type into the currently focused desktop window.'),
	key: z
		.string()
		.optional()
		.describe('Key or shortcut combo, e.g. "Enter", "Escape", "Ctrl+C", "Alt+Tab".'),
	direction: z.enum(['up', 'down']).optional().describe('Scroll wheel direction (for scroll).'),
	amount: z.number().int().positive().optional().describe('Scroll ticks (default 3).'),
	windowTitle: z
		.string()
		.optional()
		.describe('Partial window title or app name (for focus_window).'),
});

export type ComputerToolInput = z.infer<typeof computerInputSchema>;

export const COMPUTER_HIGH_RISK_ACTIONS = new Set([
	'click',
	'double_click',
	'right_click',
	'drag',
	'type',
	'key',
	'scroll',
	'focus_window',
]);

export const computerTool: AstraTool<ComputerToolInput> = {
	name: 'computer',
	description:
		'Observe and control the user desktop across native apps (Windows/macOS/Linux): capture a ' +
		'downscaled `screenshot` (returned directly as an image), list/focus open windows, and send ' +
		'mouse/keyboard input (`click`, `double_click`, `right_click`, `move`, `drag`, `type`, `key`, `scroll`). ' +
		'Always take a `screenshot` first so coordinates match the returned image pixel space. ' +
		'Prefer the `browser` tool for web tasks; use `computer` for native desktop apps.',
	inputSchema: computerInputSchema,
	readOnly: false,
	parallelSafe: false,
	requiresPermission: true,

	describeCall(input) {
		switch (input.action) {
			case 'screenshot':
				return 'capture desktop screenshot';
			case 'list_windows':
				return 'list open desktop windows';
			case 'focus_window':
				return `focus window "${input.windowTitle ?? ''}"`;
			case 'click':
			case 'double_click':
			case 'right_click':
			case 'move':
				return `${input.action} (${input.x ?? '?'}, ${input.y ?? '?'})`;
			case 'drag':
				return `drag (${input.x ?? '?'}, ${input.y ?? '?'}) -> (${input.toX ?? '?'}, ${input.toY ?? '?'})`;
			case 'type':
				return `type "${(input.text ?? '').slice(0, 40)}"`;
			case 'key':
				return `press key "${input.key ?? ''}"`;
			case 'scroll':
				return `scroll ${input.direction ?? 'down'} (${input.amount ?? 3})`;
		}
	},

	async run(input): Promise<string | RichToolOutput> {
		switch (input.action) {
			case 'screenshot': {
				const shot = await captureDesktopScreenshot();
				return {
					text:
						`Captured desktop screenshot (${shot.imageWidth}x${shot.imageHeight}, ` +
						`native screen ${shot.screenWidth}x${shot.screenHeight}). ` +
						`Use coordinates in 0..${shot.imageWidth} x 0..${shot.imageHeight}. Saved: ${shot.savedPath}`,
					images: [
						{
							base64: shot.base64,
							mediaType: shot.mediaType,
							caption: `Desktop ${shot.imageWidth}x${shot.imageHeight}`,
						},
					],
				};
			}
			case 'list_windows': {
				const wins = await listDesktopWindows();
				if (wins.length === 0) return 'No visible desktop windows found.';
				return wins
					.map((w, i) => `${i + 1}. [${w.process}${w.pid ? `:${w.pid}` : ''}] ${w.title}`)
					.join('\n');
			}
			case 'focus_window': {
				if (!input.windowTitle) return 'Error: "windowTitle" is required for focus_window.';
				return focusDesktopWindow(input.windowTitle);
			}
			case 'click':
			case 'double_click':
			case 'right_click':
			case 'move': {
				if (input.x === undefined || input.y === undefined) {
					return `Error: "x" and "y" coordinates are required for computer ${input.action}.`;
				}
				return desktopMouseAction(input.action, input.x, input.y);
			}
			case 'drag': {
				if (
					input.x === undefined ||
					input.y === undefined ||
					input.toX === undefined ||
					input.toY === undefined
				) {
					return 'Error: "x", "y", "toX", and "toY" are required for computer drag.';
				}
				return desktopDrag(input.x, input.y, input.toX, input.toY);
			}
			case 'type': {
				if (input.text === undefined) return 'Error: "text" is required for computer type.';
				return desktopTypeText(input.text);
			}
			case 'key': {
				if (!input.key) return 'Error: "key" is required for computer key.';
				return desktopPressKey(input.key);
			}
			case 'scroll':
				return desktopScroll(input.direction ?? 'down', input.amount ?? 3);
		}
	},
};
