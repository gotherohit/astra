import type { SkillInfo } from '../skills/index.js';
import type { CopyTarget } from './copy.js';
import { isSharedCommand, type SharedCommandName } from './shared.js';

export type SlashCommand =
	| { kind: 'help' }
	| { kind: 'config' }
	| { kind: 'model'; modelId?: string }
	| { kind: 'provider' }
	| { kind: 'shared'; name: SharedCommandName; args: string }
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
	| { kind: 'copy'; target: CopyTarget }
	| { kind: 'export' }
	| { kind: 'update' }
	| { kind: 'exit' }
	| { kind: 'unknown'; raw: string; args: string };

/** One choice after a command, e.g. `secure` in `/keys secure`. */
export interface CommandOption {
	value: string;
	description: string;
	/** What the user still has to type after it, e.g. `<id>`. */
	takes?: string;
	/** Picking it only fills it in, so that it needs a second Enter to run. */
	isDestructive?: boolean;
}

export interface SlashSuggestion {
	command: string;
	usage: string;
	description: string;
	kind: 'command' | 'skill';
	scope?: SkillInfo['scope'];
	takes?: string;
	isDestructive?: boolean;
	options?: readonly CommandOption[];
	/** What the command does without any of its options. */
	withoutOption?: string;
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
		usage: '/model [provider/model]',
		description: 'Search and switch models across all connected providers',
		kind: 'command',
	},
	{
		command: '/provider',
		usage: '/provider [list|remove <id>]',
		description: 'Add or edit a custom provider by its base URL',
		kind: 'command',
		withoutOption: 'Open the form to add a custom provider',
		options: [
			{ value: 'list', description: 'Show your custom providers' },
			{ value: 'remove', takes: '<id>', description: 'Delete a custom provider and its key' },
		],
	},
	{
		command: '/effort',
		usage: '/effort [level]',
		description: 'Set reasoning effort: auto | low | medium | high',
		kind: 'command',
		withoutOption: 'Show the current effort',
		options: [
			{ value: 'auto', description: 'Let the model decide' },
			{ value: 'low', description: 'Fastest and cheapest' },
			{ value: 'medium', description: 'Balanced' },
			{ value: 'high', description: 'Thinks longest, for hard problems' },
		],
	},
	{
		command: '/mcp',
		usage: '/mcp [list|reload]',
		description: 'Manage local (stdio) & HTTP/HTTPS MCP connectors',
		kind: 'command',
		withoutOption: 'Open the connector manager',
		options: [
			{ value: 'list', description: 'Show connectors and their status' },
			{ value: 'reload', description: 'Reconnect all connectors' },
		],
	},
	{
		command: '/skills',
		usage: '/skills [create <name>|reload]',
		description: 'List, create, or reload SKILL.md agent skills',
		kind: 'command',
		withoutOption: 'Show installed skills',
		options: [
			{ value: 'create', takes: '<name>', description: 'Make a new skill' },
			{ value: 'reload', description: 'Read skill files again' },
		],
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
		withoutOption: 'Switch Plan Mode on or off',
		options: [
			{ value: 'on', description: 'Read-only: Astra plans but edits nothing' },
			{ value: 'off', description: 'Allow edits again' },
			{ value: 'approve', description: 'Accept the plan and start working' },
		],
	},
	{
		command: '/memory',
		usage: '/memory [list|add <k>: <v>|forget <k>|clear]',
		description: 'View or manage persistent project memory (~/.astra/memory/)',
		kind: 'command',
		withoutOption: 'Show what Astra remembers about this project',
		options: [
			{ value: 'add', takes: '<key>: <fact>', description: 'Remember a fact' },
			{ value: 'forget', takes: '<key>', description: 'Delete one memory' },
			{ value: 'clear', isDestructive: true, description: 'Delete all memories of this project' },
		],
	},
	{
		command: '/copy',
		usage: '/copy [code|prompt]',
		description: 'Copy the last answer, code block or prompt',
		kind: 'command',
		withoutOption: 'Copy the last answer',
		options: [
			{ value: 'code', description: 'Copy only the last code block' },
			{ value: 'prompt', description: 'Copy your last prompt' },
		],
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
		usage: '/permissions [allow|ask|deny …]',
		description: 'View approvals and manage allow / ask / deny rules',
		kind: 'command',
		withoutOption: 'Show approvals and rules',
		options: [
			{ value: 'allow', takes: '<tool> <pattern>', description: 'Run without asking' },
			{ value: 'ask', takes: '<tool> <pattern>', description: 'Always ask first' },
			{ value: 'deny', takes: '<tool> <pattern>', description: 'Never allow' },
			{ value: 'remove', takes: '<number>', description: 'Delete a rule' },
			{ value: 'reset', description: 'Forget approvals given in this session' },
		],
	},
	{
		command: '/trust',
		usage: '/trust [accept|revoke]',
		description: 'Review and trust MCP servers, hooks and rules of this folder',
		kind: 'command',
		withoutOption: 'Show what this folder wants to run',
		options: [
			{ value: 'accept', description: 'Trust the settings you were just shown' },
			{ value: 'revoke', description: 'Stop trusting this folder' },
		],
	},
	{
		command: '/sandbox',
		usage: '/sandbox [on|read-only|off]',
		description: 'Confine shell commands (Linux, macOS, WSL)',
		kind: 'command',
		withoutOption: 'Show the current setting',
		options: [
			{ value: 'on', description: 'Commands may write only inside this folder, no network' },
			{ value: 'read-only', description: 'Commands may not change any file' },
			{ value: 'off', description: 'No sandbox; Astra asks before commands' },
		],
	},
	{
		command: '/lsp',
		usage: '/lsp [on|off]',
		description: 'Show language server errors to Astra after each edit',
		kind: 'command',
		withoutOption: 'Show the current setting',
		options: [
			{ value: 'on', description: 'Check for errors after each edit' },
			{ value: 'off', description: 'Do not check' },
		],
	},
	{
		command: '/ps',
		usage: '/ps [stop <id>]',
		description: 'List or stop background commands',
		kind: 'command',
		withoutOption: 'Show background commands',
		options: [
			{ value: 'stop', takes: '<id>', description: 'Stop one' },
		],
	},
	{
		command: '/keys',
		usage: '/keys [secure|plain]',
		description: 'Choose where API keys are stored',
		kind: 'command',
		withoutOption: 'Show where each API key is saved',
		options: [
			{ value: 'secure', description: 'Encrypt keys with your operating system' },
			{ value: 'plain', description: 'Keep keys in ~/.astra/astra-cred.json' },
		],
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

/** A command followed by each of its options, for picking one instead of remembering it. */
function listOptions(item: SlashSuggestion, typedOption: string): SlashSuggestion[] {
	const choices = (item.options ?? [])
		.filter((option) => option.value.startsWith(typedOption))
		.map((option): SlashSuggestion => ({
			command: `${item.command} ${option.value}`,
			usage: `${item.command} ${option.value}`,
			description: option.description,
			kind: item.kind,
			...(option.takes ? { takes: option.takes } : {}),
			...(option.isDestructive ? { isDestructive: true } : {}),
		}));
	// First, so that Enter never picks an option the user did not choose.
	const alone = { ...item, description: item.withoutOption ?? item.description };
	return typedOption === '' ? [alone, ...choices] : choices;
}

/**
 * What to put on the input line when an item is picked but cannot run yet, because it has
 * options to choose from, needs more text, or deletes something. Null when it can run as it is.
 */
export function textToContinue(item: SlashSuggestion, typed: string): string | null {
	const isTypedInFull = typed.trim().toLowerCase() === item.command;
	const needsLook = item.options !== undefined || item.isDestructive === true;
	return item.takes !== undefined || (needsLook && !isTypedInFull) ? `${item.command} ` : null;
}

/**
 * Suggestions for a slash query: matching commands and skills ("/", "/m", "/rev"), or the
 * options of a command once it is typed ("/keys", "/keys s"). Prefix matches come first.
 */
export function filterSlashSuggestions(
	input: string,
	skills: readonly SkillInfo[] = [],
): SlashSuggestion[] {
	const match = /^(\/\S*)(?: (\S*))?$/.exec(input.toLowerCase());
	if (!match) return [];
	const [, typedCommand = '/', typedOption] = match;
	const exact = COMMAND_CATALOG.find((c) => c.command === typedCommand && c.options !== undefined);
	if (typedOption !== undefined) return exact ? listOptions(exact, typedOption) : [];
	const query = typedCommand.slice(1);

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

	if (exact) {
		return [...listOptions(exact, ''), ...prefixMatches.filter((item) => item !== exact)];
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
		case '/copy': {
			const target = rest.toLowerCase();
			return { kind: 'copy', target: target === 'code' || target === 'prompt' ? target : 'answer' };
		}
		case '/export':
			return { kind: 'export' };
		case '/provider':
		case '/providers':
			// Without arguments this opens the form; `list` and `remove` are plain text.
			return rest === '' || rest.toLowerCase() === 'add'
				? { kind: 'provider' }
				: { kind: 'shared', name: 'provider', args: rest };
		case '/cost':
			return { kind: 'shared', name: 'usage', args: '' };
		case '/update':
			return { kind: 'update' };
		case '/exit':
		case '/quit':
			return { kind: 'exit' };
		default: {
			const name = cmd.slice(1);
			return isSharedCommand(name)
				? { kind: 'shared', name, args: rest }
				: { kind: 'unknown', raw: cmd, args: rest };
		}
	}
}

export const HELP_TEXT = [
	'Available commands:',
	...COMMAND_CATALOG.map((c) => `  ${c.usage.padEnd(38)} ${c.description}`),
	'',
	'Skills:',
	'  Type `/` to browse commands and installed skills interactively.',
	'  Invoke any skill directly via `/<skill-name> [instructions]`.',
	'',
	'Shortcuts:',
	'  /                    Open live command & skill menu',
	'  /command + Space     Show the choices of a command, e.g. /keys',
	'  @                    Open live workspace file picker (@file mentions)',
	'  Up / Down            Navigate menu or cycle saved prompt history',
	'  Tab                  Autocomplete selected command or skill',
	'  Esc                  Cancel active generation or close menu/dialog',
	'  Ctrl+C               Exit Astra',
].join('\n');
