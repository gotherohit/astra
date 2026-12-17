import type { SkillInfo } from '../skills/index.js';

export type SlashCommand =
	| { kind: 'help' }
	| { kind: 'config' }
	| { kind: 'model'; modelId?: string }
	| { kind: 'effort'; level?: string }
	| { kind: 'mcp'; action?: 'list' | 'reload' }
	| { kind: 'skills'; action: 'list' | 'reload' | 'create'; name?: string }
	| { kind: 'resume' }
	| { kind: 'new' }
	| { kind: 'clear' }
	| { kind: 'compact'; focus?: string }
	| { kind: 'undo' }
	| { kind: 'diff' }
	| { kind: 'steps' }
	| { kind: 'voice' }
	| { kind: 'plan'; action?: 'toggle' | 'on' | 'off' | 'approve' }
	| { kind: 'memory'; action: 'list' | 'add' | 'forget' | 'clear'; rest?: string }
	| { kind: 'export' }
	| { kind: 'status' }
	| { kind: 'usage' }
	| { kind: 'permissions'; reset: boolean }
	| { kind: 'update' }
	| { kind: 'exit' }
	| { kind: 'unknown'; raw: string; args: string };

export interface SlashSuggestion {
	command: string;
	usage: string;
	description: string;
	kind: 'command' | 'skill';
	scope?: SkillInfo['scope'];
}

export const COMMAND_CATALOG: readonly SlashSuggestion[] = [
	{
		command: '/config',
		usage: '/config',
		description: 'Configure provider, model, API key, or GCP Vertex ADC',
		kind: 'command',
	},
	{
		command: '/model',
		usage: '/model [model-id]',
		description: 'Switch model or add a custom model ID immediately',
		kind: 'command',
	},
	{
		command: '/effort',
		usage: '/effort [level]',
		description: 'Set reasoning effort: auto | low | medium | high',
		kind: 'command',
	},
	{
		command: '/mcp',
		usage: '/mcp [list|reload]',
		description: 'Manage local (stdio) & HTTP/HTTPS MCP connectors',
		kind: 'command',
	},
	{
		command: '/skills',
		usage: '/skills [create <name>|reload]',
		description: 'List, create, or reload SKILL.md agent skills',
		kind: 'command',
	},
	{
		command: '/resume',
		usage: '/resume',
		description: 'Pick and resume a saved session in this folder',
		kind: 'command',
	},
	{
		command: '/new',
		usage: '/new',
		description: 'Start a fresh session (keeps prior session saved)',
		kind: 'command',
	},
	{
		command: '/compact',
		usage: '/compact [focus]',
		description: 'Compact older turns into structured working memory',
		kind: 'command',
	},
	{
		command: '/undo',
		usage: '/undo',
		description: 'Revert file edits/writes from the last agent turn',
		kind: 'command',
	},
	{
		command: '/diff',
		usage: '/diff',
		description: 'Show git status and uncommitted diff summary',
		kind: 'command',
	},
	{
		command: '/steps',
		usage: '/steps',
		description: 'Expand full intermediate tool steps from the last turn',
		kind: 'command',
	},
	{
		command: '/voice',
		usage: '/voice',
		description: 'Enter interactive push-to-talk Voice Mode (STT + spoken replies)',
		kind: 'command',
	},
	{
		command: '/plan',
		usage: '/plan [on|off|approve]',
		description: 'Toggle read-only Plan Mode (review plan before editing files)',
		kind: 'command',
	},
	{
		command: '/memory',
		usage: '/memory [list|add <k>: <v>|forget <k>|clear]',
		description: 'View or manage persistent project memory (~/.astra/memory/)',
		kind: 'command',
	},
	{
		command: '/export',
		usage: '/export',
		description: 'Export current session transcript to a Markdown file',
		kind: 'command',
	},
	{
		command: '/status',
		usage: '/status',
		description: 'Show model, effort, MCP, skills, checkpoints, and usage',
		kind: 'command',
	},
	{
		command: '/usage',
		usage: '/usage',
		description: 'Show session token usage and turn count',
		kind: 'command',
	},
	{
		command: '/permissions',
		usage: '/permissions [reset]',
		description: 'View or clear session-approved tools',
		kind: 'command',
	},
	{
		command: '/update',
		usage: '/update',
		description: 'Check npm for a newer version of Astra',
		kind: 'command',
	},
	{
		command: '/clear',
		usage: '/clear',
		description: 'Clear screen and start a fresh session',
		kind: 'command',
	},
	{
		command: '/help',
		usage: '/help',
		description: 'Show all commands and keyboard shortcuts',
		kind: 'command',
	},
	{
		command: '/exit',
		usage: '/exit',
		description: 'Exit Astra cleanly',
		kind: 'command',
	},
];

/**
 * Filters built-in commands + installed skills matching a slash query (e.g. "/", "/m", "/rev").
 * Prefix matches are ranked ahead of substring matches.
 */
export function filterSlashSuggestions(
	input: string,
	skills: readonly SkillInfo[] = [],
): SlashSuggestion[] {
	const trimmed = input.trim().toLowerCase();
	if (!trimmed.startsWith('/')) return [];
	const query = trimmed.slice(1);

	const skillItems: SlashSuggestion[] = skills.map((s) => ({
		command: `/${s.name}`,
		usage: `/${s.name} [prompt]`,
		description: s.description,
		kind: 'skill',
		scope: s.scope,
	}));

	const all = [...COMMAND_CATALOG, ...skillItems];
	if (query === '') return all;

	const prefixMatches: SlashSuggestion[] = [];
	const substringMatches: SlashSuggestion[] = [];

	for (const item of all) {
		const name = item.command.slice(1).toLowerCase();
		const desc = item.description.toLowerCase();
		if (name.startsWith(query)) {
			prefixMatches.push(item);
		} else if (name.includes(query) || desc.includes(query)) {
			substringMatches.push(item);
		}
	}

	return [...prefixMatches, ...substringMatches];
}

export function parseSlashCommand(input: string): SlashCommand | null {
	const trimmed = input.trim();
	if (!trimmed.startsWith('/')) return null;

	const parts = trimmed.split(/\s+/);
	const cmd = (parts[0] ?? '').toLowerCase();
	const rest = trimmed.slice((parts[0] ?? '').length).trim();

	switch (cmd) {
		case '/help':
		case '/?':
			return { kind: 'help' };
		case '/config':
			return { kind: 'config' };
		case '/model':
			return rest !== '' ? { kind: 'model', modelId: rest } : { kind: 'model' };
		case '/effort':
			return rest !== '' ? { kind: 'effort', level: rest.toLowerCase() } : { kind: 'effort' };
		case '/mcp':
		case '/connectors': {
			const sub = rest.toLowerCase();
			if (sub === 'list') return { kind: 'mcp', action: 'list' };
			if (sub === 'reload') return { kind: 'mcp', action: 'reload' };
			return { kind: 'mcp' };
		}
		case '/skills':
		case '/skill': {
			const subParts = rest.split(/\s+/).filter(Boolean);
			const sub = (subParts[0] ?? '').toLowerCase();
			if (sub === 'reload') return { kind: 'skills', action: 'reload' };
			if (sub === 'create' || sub === 'new') {
				const name = subParts.slice(1).join('-').trim();
				return { kind: 'skills', action: 'create', ...(name ? { name } : {}) };
			}
			return { kind: 'skills', action: 'list' };
		}
		case '/resume':
		case '/sessions':
		case '/history':
			return { kind: 'resume' };
		case '/new':
			return { kind: 'new' };
		case '/clear':
			return { kind: 'clear' };
		case '/compact':
			return rest !== '' ? { kind: 'compact', focus: rest } : { kind: 'compact' };
		case '/undo':
			return { kind: 'undo' };
		case '/diff':
			return { kind: 'diff' };
		case '/steps':
		case '/trace':
			return { kind: 'steps' };
		case '/voice':
			return { kind: 'voice' };
		case '/plan': {
			const sub = rest.toLowerCase();
			if (sub === 'on') return { kind: 'plan', action: 'on' };
			if (sub === 'off') return { kind: 'plan', action: 'off' };
			if (sub === 'approve' || sub === 'execute' || sub === 'go') {
				return { kind: 'plan', action: 'approve' };
			}
			return { kind: 'plan', action: 'toggle' };
		}
		case '/memory':
		case '/mem': {
			const subParts = rest.split(/\s+/).filter(Boolean);
			const sub = (subParts[0] ?? '').toLowerCase();
			const remainder = rest.slice((subParts[0] ?? '').length).trim();
			if (sub === 'add' || sub === 'save') return { kind: 'memory', action: 'add', rest: remainder };
			if (sub === 'forget' || sub === 'delete' || sub === 'rm') {
				return { kind: 'memory', action: 'forget', rest: remainder };
			}
			if (sub === 'clear') return { kind: 'memory', action: 'clear' };
			return { kind: 'memory', action: 'list' };
		}
		case '/export':
			return { kind: 'export' };
		case '/status':
			return { kind: 'status' };
		case '/usage':
		case '/cost':
			return { kind: 'usage' };
		case '/permissions':
			return { kind: 'permissions', reset: rest.toLowerCase() === 'reset' };
		case '/update':
			return { kind: 'update' };
		case '/exit':
		case '/quit':
			return { kind: 'exit' };
		default:
			return { kind: 'unknown', raw: cmd, args: rest };
	}
}

export const HELP_TEXT = [
	'Available commands:',
	...COMMAND_CATALOG.map((c) => `  ${c.usage.padEnd(32)} ${c.description}`),
	'',
	'Skills:',
	'  Type `/` to browse commands and installed skills interactively.',
	'  Invoke any skill directly via `/<skill-name> [instructions]`.',
	'',
	'Shortcuts:',
	'  /                    Open live command & skill menu',
	'  @                    Open live workspace file picker (@file mentions)',
	'  Up / Down            Navigate menu or cycle saved prompt history',
	'  Tab                  Autocomplete selected command or skill',
	'  Esc                  Cancel active generation or close menu/dialog',
	'  Ctrl+C               Exit Astra',
].join('\n');
