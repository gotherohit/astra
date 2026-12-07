export type SlashCommand =
	| { kind: 'help' }
	| { kind: 'config' }
	| { kind: 'model'; modelId?: string }
	| { kind: 'effort'; level?: string }
	| { kind: 'mcp'; action?: 'list' | 'reload' }
	| { kind: 'resume' }
	| { kind: 'new' }
	| { kind: 'clear' }
	| { kind: 'compact'; focus?: string }
	| { kind: 'usage' }
	| { kind: 'permissions'; reset: boolean }
	| { kind: 'update' }
	| { kind: 'exit' }
	| { kind: 'unknown'; raw: string };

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
			return { kind: 'unknown', raw: cmd };
	}
}

export const HELP_TEXT = [
	'Available commands:',
	'  /config              Configure provider, model, and API key',
	'  /model [model-id]    Switch model or add a custom model ID immediately',
	'  /effort [level]      Set reasoning effort: auto | low | medium | high (where supported)',
	'  /mcp [list|reload]   Manage local (stdio) & HTTP/HTTPS MCP connectors',
	'  /resume              Resume a saved session in this folder (alias: /sessions)',
	'  /new                 Start a fresh session (keeps prior session saved)',
	'  /compact [focus]     Compact older turns into structured working memory',
	'  /usage               Show session token usage and turn count',
	'  /permissions [reset] View or clear session-approved tools',
	'  /update              Check npm for a newer version of Astra',
	'  /clear               Clear screen and start a fresh session',
	'  /help                Show this help message',
	'  /exit                Exit Astra',
	'',
	'Shortcuts:',
	'  Esc                  Cancel active generation or close dialog',
	'  Up / Down            Cycle through saved prompt history',
	'  Ctrl+C               Exit Astra',
].join('\n');
