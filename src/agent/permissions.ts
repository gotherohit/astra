import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { z } from 'zod';
import { PermissionRuleSchema, loadConfig, type PermissionRule } from '../config/config.js';
import { isProjectTrusted } from '../config/trust.js';
import { matchPattern, parseShellCommand, suggestPattern } from './shellCommand.js';
import { isPathInsideWorkspace, realPath, resolveToolPath } from './tools/pathUtils.js';

export type PermissionDecision = 'allow-once' | 'allow-session' | 'deny';

export interface PermissionRequest {
	toolName: string;
	summary: string;
	input: unknown;
	reason: string;
	risk: 'normal' | 'high';
	/** What "allow for this session" would cover, e.g. `npm test *`. */
	sessionScope?: string;
}

export type PermissionPromptHandler = (
	request: PermissionRequest,
) => Promise<PermissionDecision>;

const DANGEROUS_COMMAND_PATTERNS: RegExp[] = [
	/\brm\s+-[^\n]*r[^\n]*f[^\n]*\s+([/~]|[A-Za-z]:\\)/i,
	/\brm\s+-[^\n]*f[^\n]*r[^\n]*\s+([/~]|[A-Za-z]:\\)/i,
	/\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force/i,
	/\b(rd|rmdir)\b[^\n]*\s\/s\b/i,
	/\bdel\b[^\n]*\s\/s\b/i,
	/\b(mkfs|fdisk|diskpart|format\s+[a-z]:)\b/i,
	/\bdd\s+if=/i,
	/\b(shutdown|reboot|halt|poweroff)\b/i,
	/\b(curl|wget)\b[^\n|]*\|\s*(ba)?sh\b/i,
	/\bInvoke-Expression\b|\biex\b/i,
	/\bgit\s+push\s+[^\n]*(--force\b|-f\b)/i,
	/\bgit\s+reset\s+--hard\b/i,
	/\bgit\s+clean\s+-[a-z]*f/i,
];

export function isDangerousCommand(command: string): boolean {
	return DANGEROUS_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
}

export interface ToolPermissionCheck {
	toolName: string;
	requiresPermission: boolean;
	readOnly: boolean;
	input: unknown;
	summary: string;
	cwd: string;
	/** True when the OS sandbox will confine this command. */
	sandboxed?: boolean;
}

type Verdict =
	| { effect: 'allow' }
	| { effect: 'deny'; reason: string }
	| { effect: 'ask'; request: PermissionRequest };

function getString(input: unknown, key: string): string | null {
	if (typeof input !== 'object' || input === null) return null;
	const val = (input as Record<string, unknown>)[key];
	return typeof val === 'string' && val.trim() !== '' ? val : null;
}

/** Extracts a filesystem path from common tool input shapes, if present. */
function extractTargetPath(input: unknown): string | null {
	return getString(input, 'filePath') ?? getString(input, 'path') ?? getString(input, 'cwd');
}

/**
 * Files that can later run code or change Astra's own safety settings. Writing them
 * always needs an explicit yes, even when edits are session-approved.
 */
function isProtectedPath(absPath: string, cwd: string): boolean {
	if (isPathInsideWorkspace(absPath, join(homedir(), '.astra'))) return true;
	const real = realPath(absPath);
	const parts = relative(realPath(cwd), real)
		.split(/[\\/]/)
		.map((p) => p.toLowerCase());
	if (parts.includes('.git')) return true;
	return parts.includes('.astra') && /^(mcp|hooks|permissions)\.json$/i.test(basename(real));
}

/** `.env`, `.env.local` and similar, but not the committed templates. */
export function isSecretFile(path: string): boolean {
	const name = basename(path).toLowerCase();
	return /^\.env(\..+)?$/.test(name) && !/\.(example|sample|template|dist)$/.test(name);
}

const RulesFileSchema = z.object({ permissions: z.array(PermissionRuleSchema).default([]) });

/** Project rules first, the user's own rules last, because the last match wins. */
export function loadPermissionRules(cwd: string): PermissionRule[] {
	const project = join(cwd, '.astra', 'permissions.json');
	let projectRules: PermissionRule[] = [];
	if (existsSync(project)) {
		try {
			projectRules = RulesFileSchema.parse(JSON.parse(readFileSync(project, 'utf-8'))).permissions;
			// An untrusted repo may make Astra stricter, never looser.
			if (!isProjectTrusted(cwd)) projectRules = projectRules.filter((r) => r.effect !== 'allow');
		} catch {
			projectRules = [];
		}
	}
	return [...projectRules, ...(loadConfig().permissions ?? [])];
}

export class PermissionManager {
	private readonly sessionAllowed = new Set<string>();
	/** Approved command text -> whether it is a prefix pattern or that exact command. */
	private readonly sessionCommands = new Map<string, { isPrefix: boolean }>();
	/** Prompts are shown one at a time, even when parallel subagents ask at once. */
	private queue: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly getRules: (cwd: string) => PermissionRule[] = loadPermissionRules,
	) {}

	getSessionAllowed(): string[] {
		return [
			...[...this.sessionAllowed].sort(),
			...[...this.sessionCommands.keys()].sort().map((p) => `bash(${p})`),
		];
	}

	resetSession(): void {
		this.sessionAllowed.clear();
		this.sessionCommands.clear();
	}

	allowForSession(toolName: string): void {
		this.sessionAllowed.add(toolName);
	}

	private matchRule(
		rules: PermissionRule[],
		toolName: string,
		resource: string,
	): PermissionRule | undefined {
		// "edit" rules cover both ways of changing a file.
		const names = toolName === 'write' ? ['write', 'edit'] : [toolName];
		for (let i = rules.length - 1; i >= 0; i--) {
			const rule = rules[i]!;
			if (names.some((n) => matchPattern(rule.tool, n)) && matchPattern(rule.pattern, resource)) {
				return rule;
			}
		}
		return undefined;
	}

	private ruleEffect(check: ToolPermissionCheck): PermissionRule['effect'] | undefined {
		const rules = this.getRules(check.cwd);
		if (rules.length === 0) return undefined;
		if (check.toolName === 'bash') {
			const command = getString(check.input, 'command') ?? '';
			const { segments, opaque } = parseShellCommand(command);
			const whole = this.matchRule(rules, 'bash', command)?.effect;
			const parts = segments.map((s) => this.matchRule(rules, 'bash', s)?.effect);
			if (whole === 'deny' || parts.includes('deny')) return 'deny';
			if (parts.includes('ask')) return 'ask';
			// Every part must be allowed on its own; an unparseable line never is.
			const allAllowed = parts.length > 0 && parts.every((e) => e === 'allow');
			return allAllowed && !opaque ? 'allow' : undefined;
		}
		const path = extractTargetPath(check.input);
		if (path !== null) {
			const abs = resolveToolPath(path, check.cwd);
			const inside = isPathInsideWorkspace(abs, check.cwd);
			const resource = (inside ? relative(check.cwd, abs) : abs).replace(/\\/g, '/');
			return this.matchRule(rules, check.toolName, resource)?.effect;
		}
		const resource = getString(check.input, 'url') ?? check.summary;
		return this.matchRule(rules, check.toolName, resource)?.effect;
	}

	private decide(check: ToolPermissionCheck): Verdict {
		const rule = this.ruleEffect(check);
		if (rule === 'deny') {
			return {
				effect: 'deny',
				reason: `Blocked by a permission rule: ${check.toolName}(${check.summary}).`,
			};
		}
		const ask = (
			reason: string,
			risk: 'normal' | 'high' = 'normal',
			sessionScope?: string,
		): Verdict => ({
			effect: 'ask',
			request: {
				toolName: check.toolName,
				summary: check.summary,
				input: check.input,
				reason,
				risk,
				...(sessionScope ? { sessionScope } : {}),
			},
		});

		const isBash = check.toolName === 'bash';
		const command = isBash ? (getString(check.input, 'command') ?? '') : '';
		const targetPath = extractTargetPath(check.input);
		const absPath = targetPath === null ? null : resolveToolPath(targetPath, check.cwd);
		const outside = absPath !== null && !isPathInsideWorkspace(absPath, check.cwd);
		const action = getString(check.input, 'action') ?? '';

		// 1. High-risk actions always need a fresh yes; allow rules cannot skip them.
		if (isBash && isDangerousCommand(command)) {
			return ask('Command matches high-risk/destructive pattern', 'high');
		}
		if (check.toolName === 'computer' && !['screenshot', 'list_windows', 'move'].includes(action)) {
			return ask(
				`Controls OS desktop input (${action || 'action'}) — requires explicit confirmation`,
				'high',
			);
		}
		if (check.toolName === 'browser' && action === 'evaluate') {
			return ask('Executes arbitrary JavaScript inside the browser page', 'high');
		}
		if (outside && !check.readOnly) {
			return ask('Modifies path outside current workspace', 'high');
		}
		if (absPath !== null && !check.readOnly && !isBash && isProtectedPath(absPath, check.cwd)) {
			return ask('Changes git internals or Astra configuration that can run code', 'high');
		}

		// 2. The user's rules.
		if (rule === 'allow') return { effect: 'allow' };
		if (rule === 'ask') return ask('A permission rule asks for confirmation');

		// 3. Defaults.
		if (outside) return ask('Accesses path outside current workspace');
		if (absPath !== null && check.readOnly && isSecretFile(absPath)) {
			return ask('Reads a secrets file and sends its contents to the model provider');
		}
		if (!check.requiresPermission) return { effect: 'allow' };
		if (this.sessionAllowed.has(check.toolName)) return { effect: 'allow' };

		if (isBash) {
			if (check.sandboxed || this.isCommandSessionAllowed(command)) return { effect: 'allow' };
			const scope = this.sessionPatterns(command).map((p) => p.text);
			return ask('Commands can modify files or system state', 'normal', scope.join(', '));
		}
		return ask(
			check.readOnly
				? `Tool "${check.toolName}" requires permission`
				: `Tool "${check.toolName}" can modify files or system state`,
		);
	}

	private sessionPatterns(command: string): Array<{ text: string; isPrefix: boolean }> {
		const { segments, opaque } = parseShellCommand(command);
		if (opaque) return [{ text: command.trim(), isPrefix: false }];
		return segments.map(suggestPattern);
	}

	private isCommandSessionAllowed(command: string): boolean {
		if (this.sessionCommands.get(command.trim())?.isPrefix === false) return true;
		const { segments, opaque } = parseShellCommand(command);
		if (opaque || segments.length === 0) return false;
		const approved = [...this.sessionCommands];
		return segments.every((s) =>
			approved.some(([text, { isPrefix }]) => (isPrefix ? matchPattern(text, s) : text === s)),
		);
	}

	/** Returns null when the call may run without prompting. */
	evaluate(check: ToolPermissionCheck): PermissionRequest | null {
		const verdict = this.decide(check);
		if (verdict.effect === 'allow') return null;
		if (verdict.effect === 'ask') return verdict.request;
		return {
			toolName: check.toolName,
			summary: check.summary,
			input: check.input,
			reason: verdict.reason,
			risk: 'high',
		};
	}

	/**
	 * Checks policy and invokes `prompt` if confirmation is needed.
	 * Fail-safe: denies if confirmation is required and no handler is provided.
	 */
	async authorize(
		check: ToolPermissionCheck,
		prompt?: PermissionPromptHandler,
	): Promise<{ allowed: boolean; reason?: string }> {
		const first = this.decide(check);
		if (first.effect === 'allow') return { allowed: true };
		if (first.effect === 'deny') return { allowed: false, reason: first.reason };
		if (prompt === undefined) {
			return {
				allowed: false,
				reason: `Permission denied for "${check.toolName}" (${first.request.reason}; no approval handler available).`,
			};
		}

		const turn = this.queue.then(async (): Promise<{ allowed: boolean; reason?: string }> => {
			// An earlier prompt in the queue may have approved this for the session.
			const verdict = this.decide(check);
			if (verdict.effect === 'allow') return { allowed: true };
			if (verdict.effect === 'deny') return { allowed: false, reason: verdict.reason };
			const decision = await prompt(verdict.request);
			if (decision === 'deny') {
				return { allowed: false, reason: `User denied permission for "${check.toolName}".` };
			}
			// High-risk calls are never remembered.
			if (decision === 'allow-session' && verdict.request.risk !== 'high') {
				if (check.toolName === 'bash') {
					for (const p of this.sessionPatterns(getString(check.input, 'command') ?? '')) {
						this.sessionCommands.set(p.text, { isPrefix: p.isPrefix });
					}
				} else {
					this.sessionAllowed.add(check.toolName);
				}
			}
			return { allowed: true };
		});
		this.queue = turn.catch(() => undefined);
		return turn;
	}
}
