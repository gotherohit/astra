import { isPathInsideWorkspace, resolveToolPath } from './tools/pathUtils.js';

export type PermissionDecision = 'allow-once' | 'allow-session' | 'deny';

export interface PermissionRequest {
	toolName: string;
	summary: string;
	input: unknown;
	reason: string;
	risk: 'normal' | 'high';
}

export type PermissionPromptHandler = (
	request: PermissionRequest,
) => Promise<PermissionDecision>;

const DANGEROUS_COMMAND_PATTERNS: RegExp[] = [
	/\brm\s+-[^\n]*r[^\n]*f[^\n]*\s+([/~]|[A-Za-z]:\\)/i,
	/\brm\s+-[^\n]*f[^\n]*r[^\n]*\s+([/~]|[A-Za-z]:\\)/i,
	/\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force/i,
	/\b(mkfs|fdisk|diskpart|format\s+[a-z]:)\b/i,
	/\bdd\s+if=/i,
	/\b(shutdown|reboot|halt|poweroff)\b/i,
	/\b(curl|wget)\b[^\n|]*\|\s*(ba)?sh\b/i,
	/\bInvoke-Expression\b|\biex\b/i,
	/\bgit\s+push\s+[^\n]*--force\b/i,
	/\bgit\s+reset\s+--hard\b/i,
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
}

/**
 * Extracts a filesystem path from common tool input shapes, if present.
 */
function extractTargetPath(input: unknown): string | null {
	if (typeof input !== 'object' || input === null) return null;
	const obj = input as Record<string, unknown>;
	for (const key of ['filePath', 'path', 'cwd']) {
		const val = obj[key];
		if (typeof val === 'string' && val.trim() !== '') {
			return val;
		}
	}
	return null;
}

export class PermissionManager {
	private readonly sessionAllowed = new Set<string>();

	getSessionAllowed(): string[] {
		return [...this.sessionAllowed].sort();
	}

	resetSession(): void {
		this.sessionAllowed.clear();
	}

	allowForSession(toolName: string): void {
		this.sessionAllowed.add(toolName);
	}

	/**
	 * Evaluates whether a tool call needs interactive user confirmation.
	 * Returns null when the call is permitted without prompting.
	 */
	evaluate(check: ToolPermissionCheck): PermissionRequest | null {
		const targetPath = extractTargetPath(check.input);
		const outsideWorkspace =
			targetPath !== null &&
			!isPathInsideWorkspace(resolveToolPath(targetPath, check.cwd), check.cwd);

		if (check.toolName === 'bash') {
			const cmd =
				typeof check.input === 'object' &&
				check.input !== null &&
				typeof (check.input as Record<string, unknown>).command === 'string'
					? ((check.input as Record<string, unknown>).command as string)
					: '';
			if (isDangerousCommand(cmd)) {
				return {
					toolName: check.toolName,
					summary: check.summary,
					input: check.input,
					reason: 'Command matches high-risk/destructive pattern',
					risk: 'high',
				};
			}
		}

		// Computer-use OS input actions (mouse/keyboard/window control) are always high-risk
		if (check.toolName === 'computer') {
			const action =
				typeof check.input === 'object' &&
				check.input !== null &&
				typeof (check.input as Record<string, unknown>).action === 'string'
					? ((check.input as Record<string, unknown>).action as string)
					: '';
			if (action !== 'screenshot' && action !== 'list_windows' && action !== 'move') {
				return {
					toolName: check.toolName,
					summary: check.summary,
					input: check.input,
					reason: `Controls OS desktop input (${action || 'action'}) — requires explicit confirmation`,
					risk: 'high',
				};
			}
		}

		// Arbitrary page JS execution in browser is high-risk
		if (check.toolName === 'browser') {
			const action =
				typeof check.input === 'object' &&
				check.input !== null &&
				typeof (check.input as Record<string, unknown>).action === 'string'
					? ((check.input as Record<string, unknown>).action as string)
					: '';
			if (action === 'evaluate') {
				return {
					toolName: check.toolName,
					summary: check.summary,
					input: check.input,
					reason: 'Executes arbitrary JavaScript inside the browser page',
					risk: 'high',
				};
			}
		}

		if (outsideWorkspace) {
			return {
				toolName: check.toolName,
				summary: check.summary,
				input: check.input,
				reason: check.readOnly
					? 'Accesses path outside current workspace'
					: 'Modifies path outside current workspace',
				risk: check.readOnly ? 'normal' : 'high',
			};
		}

		if (!check.requiresPermission) {
			return null;
		}

		if (this.sessionAllowed.has(check.toolName)) {
			return null;
		}

		return {
			toolName: check.toolName,
			summary: check.summary,
			input: check.input,
			reason: check.readOnly
				? `Tool "${check.toolName}" requires permission`
				: `Tool "${check.toolName}" can modify files or system state`,
			risk: 'normal',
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
		const request = this.evaluate(check);
		if (request === null) {
			return { allowed: true };
		}
		if (prompt === undefined) {
			return {
				allowed: false,
				reason: `Permission denied for "${check.toolName}" (${request.reason}; no approval handler available).`,
			};
		}

		const decision = await prompt(request);
		if (decision === 'allow-session') {
			// Never auto-allow high-risk calls permanently; allow only normal-risk tool for session.
			if (request.risk !== 'high') {
				this.sessionAllowed.add(check.toolName);
			}
			return { allowed: true };
		}
		if (decision === 'allow-once') {
			return { allowed: true };
		}
		return {
			allowed: false,
			reason: `User denied permission for "${check.toolName}".`,
		};
	}
}
