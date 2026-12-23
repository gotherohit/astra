import { DEFAULT_MAX_STEPS } from '../agent/AstraAgent.js';
import { formatCostUsd } from '../agent/cost.js';
import { getActiveModelSummary } from '../agent/model.js';
import { loadPermissionRules, type PermissionManager } from '../agent/permissions.js';
import { backgroundProcesses } from '../agent/processes.js';
import { getSandboxSupport } from '../agent/sandbox.js';
import { getShell } from '../agent/shell.js';
import { getSessionCostUsd } from '../agent/turns.js';
import type { SessionUsage } from '../agent/types.js';
import { formatTokens } from '../config/catalog.js';
import {
	getReasoningEffort,
	loadConfig,
	PermissionRuleSchema,
	ReasoningEffortSchema,
	saveConfig,
	setReasoningEffort,
	type AstraConfig,
} from '../config/config.js';
import { getCredentialStorage, getCredentialStore, moveCredentials } from '../config/credentials/index.js';
import { formatModelList, removeCustomProvider } from '../config/customProviders.js';
import {
	getProjectTrust,
	isLspEnabled,
	revokeProjectTrust,
	setLspEnabled,
	trustProject,
} from '../config/trust.js';
import { describeLanguageServers, stopLanguageServers } from '../lsp/index.js';
import type { McpServerStatus } from '../mcp/manager.js';

/**
 * Commands that behave identically in the terminal and in Web Studio. Each one takes
 * text and returns text, so a new command added here appears in both at once.
 */
export interface SharedCommandContext {
	cwd: string;
	permissions: PermissionManager;
	usage: SessionUsage;
	sessionId: string;
	planMode: boolean;
	hasSummary: boolean;
	undoCount: number;
	mcpStatuses: McpServerStatus[];
	skillCount: number;
}

export interface SharedCommandResult {
	message: string;
	/** Project MCP servers may start or must stop: reconnect them. */
	reloadMcp?: boolean;
}

export const SHARED_COMMANDS = [
	'permissions', 'trust', 'sandbox', 'lsp', 'ps', 'keys', 'provider', 'effort', 'status', 'usage',
] as const;
export type SharedCommandName = (typeof SHARED_COMMANDS)[number];

export function isSharedCommand(name: string): name is SharedCommandName {
	return (SHARED_COMMANDS as readonly string[]).includes(name);
}

function updateConfig(change: (config: AstraConfig) => void): void {
	const config = loadConfig();
	change(config);
	saveConfig(config);
}

export async function runSharedCommand(
	name: SharedCommandName,
	args: string,
	ctx: SharedCommandContext,
): Promise<SharedCommandResult> {
	const [sub = '', ...restWords] = args.trim().split(/\s+/);
	const action = sub.toLowerCase();
	const rest = args.trim().slice(sub.length).trim();
	switch (name) {
		case 'permissions':
			return { message: permissionsCommand(action, rest, ctx) };
		case 'trust':
			return trustCommand(action, ctx.cwd);
		case 'sandbox':
			return { message: sandboxCommand(action) };
		case 'lsp':
			return { message: lspCommand(action, ctx.cwd) };
		case 'ps':
			return { message: await processCommand(action, restWords[0]) };
		case 'keys':
			return { message: await keysCommand(action, rest) };
		case 'provider':
			return { message: await providerCommand(action, rest) };
		case 'effort':
			return { message: effortCommand(action) };
		case 'status':
			return { message: describeStatus(ctx) };
		case 'usage':
			return { message: describeUsage(ctx) };
	}
}

// ---------- /permissions ----------

const PERMISSIONS_USAGE = [
	'Add rules with:',
	'- `/permissions allow bash npm test *` — run matching commands without asking',
	'- `/permissions ask edit src/config/*` — always ask for matching files',
	'- `/permissions deny read *.pem` — never allow',
	'- `/permissions remove <number>` · `/permissions reset` (clears session approvals)',
	'The last matching rule wins. Destructive commands always ask, whatever the rules say.',
].join('\n');

function permissionsCommand(action: string, rest: string, ctx: SharedCommandContext): string {
	if (action === 'reset') {
		ctx.permissions.resetSession();
		return 'Cleared all session-approved tool permissions.';
	}
	if (action === 'allow' || action === 'ask' || action === 'deny') {
		// Accept both "bash npm test *" and "bash(npm test *)".
		const match = /^([\w*?-]+)(?:\((.*)\)|\s+(.+))?$/s.exec(rest);
		if (!match) return PERMISSIONS_USAGE;
		const rule = PermissionRuleSchema.parse({
			effect: action,
			tool: match[1],
			pattern: (match[2] ?? match[3] ?? '*').trim(),
		});
		updateConfig((c) => {
			c.permissions = [...(c.permissions ?? []), rule];
		});
		return `Added rule: ${action} ${rule.tool}(${rule.pattern}). It applies in every folder.`;
	}
	if (action === 'remove') {
		const index = Number(rest) - 1;
		const rule = loadConfig().permissions?.[index];
		if (!rule) return `No rule number "${rest}". Run \`/permissions\` to see them.`;
		updateConfig((c) => {
			c.permissions = c.permissions?.filter((_, i) => i !== index);
		});
		return `Removed rule: ${rule.effect} ${rule.tool}(${rule.pattern}).`;
	}
	const own = loadConfig().permissions ?? [];
	const project = loadPermissionRules(ctx.cwd).slice(0, -own.length || undefined);
	const session = ctx.permissions.getSessionAllowed();
	const lines = [
		`Approved for this session: ${session.length > 0 ? session.join(', ') : 'nothing yet'}`,
		'',
		own.length > 0 ? 'Your rules:' : 'Your rules: none',
		...own.map((r, i) => `${i + 1}. ${r.effect} ${r.tool}(${r.pattern})`),
	];
	if (project.length > 0) {
		lines.push('', 'Rules from this project (.astra/permissions.json):');
		lines.push(...project.map((r) => `- ${r.effect} ${r.tool}(${r.pattern})`));
	}
	return [...lines, '', PERMISSIONS_USAGE].join('\n');
}

// ---------- /trust ----------

/** What the user last saw per folder, so accepting trusts exactly that and nothing newer. */
const shownTrust = new Map<string, string>();

function trustCommand(action: string, cwd: string): SharedCommandResult {
	if (action === 'revoke' || action === 'off') {
		revokeProjectTrust(cwd);
		return {
			message: 'This folder is no longer trusted. Its MCP servers, hooks and allow rules are off.',
			reloadMcp: true,
		};
	}
	const trust = getProjectTrust(cwd);
	if (trust.files.length === 0) {
		return { message: 'This folder has no .astra MCP servers, hooks or permission rules, so there is nothing to trust.' };
	}
	if (trust.trusted) {
		return { message: `This folder is trusted (${trust.files.join(', ')}). Run \`/trust revoke\` to undo.` };
	}
	if (action === 'accept' && shownTrust.get(cwd) === trust.hash) {
		trustProject(cwd, trust.hash);
		return {
			message: 'Folder trusted. If these files change, Astra will ask again.',
			reloadMcp: true,
		};
	}
	shownTrust.set(cwd, trust.hash);
	return {
		message: [
			'This folder contains settings that can run programs on your computer. They are off until you trust it:',
			...trust.details.map((d) => `- ${d}`),
			'',
			'Only continue if you trust whoever wrote them: `/trust accept`',
		].join('\n'),
	};
}

// ---------- /sandbox, /lsp ----------

function sandboxCommand(action: string): string {
	const support = getSandboxSupport();
	const mode = loadConfig().sandbox ?? 'off';
	const set = (next: 'off' | 'workspace-write' | 'read-only') =>
		updateConfig((c) => {
			c.sandbox = next;
		});
	if (action === 'off') {
		set('off');
		return 'Sandbox off. Astra asks before running commands.';
	}
	if (action === 'on' || action === 'workspace-write' || action === 'read-only') {
		if (!support.available) return `The sandbox cannot be turned on here. ${support.reason}`;
		const next = action === 'read-only' ? 'read-only' : 'workspace-write';
		set(next);
		return [
			`Sandbox on (${next}, ${support.engine}). Commands run without asking, because they are confined:`,
			next === 'read-only' ? '- no file changes' : '- writes only inside this workspace; .git and .astra stay read-only',
			'- no network access, and no access to your saved API keys',
			'Anything that needs more asks you first. Destructive commands still ask.',
		].join('\n');
	}
	if (!support.available) return `Sandbox: not available. ${support.reason}`;
	return `Sandbox: ${mode} (${support.engine}).\nUsage: \`/sandbox on\` · \`/sandbox read-only\` · \`/sandbox off\``;
}

function lspCommand(action: string, cwd: string): string {
	if (action === 'on' || action === 'off') {
		setLspEnabled(cwd, action === 'on');
		if (action === 'off') stopLanguageServers();
	}
	const isOn = isLspEnabled(cwd);
	return [
		isOn
			? 'Language server checks: on for this folder. After each edit Astra sees the errors your editor would show.'
			: 'Language server checks: off. `/lsp on` turns them on for this folder. Language servers load project code, so only use it in folders you trust.',
		...describeLanguageServers(cwd).map((l) => `- ${l}`),
	].join('\n');
}

// ---------- /ps ----------

async function processCommand(action: string, id: string | undefined): Promise<string> {
	if (action === 'stop' || action === 'kill') {
		if (!id) return 'Usage: `/ps stop <id>`';
		return (await backgroundProcesses.stop(id)) ? `Stopped ${id}.` : `No background command "${id}".`;
	}
	const all = backgroundProcesses.list();
	if (all.length === 0) return 'No background commands.';
	return [
		'Background commands:',
		...all.map((p) => `- ${p.id} [${p.status}, ${p.seconds}s] \`${p.command}\``),
		'',
		'Stop one with `/ps stop <id>`. All of them stop when Astra exits.',
	].join('\n');
}

// ---------- /keys ----------

async function keysCommand(action: string, rest: string): Promise<string> {
	if (action === 'secure' && rest.toLowerCase() !== 'confirm') {
		return [
			'This moves your saved API keys out of `~/.astra/astra-cred.json` into the secure storage of your operating system.',
			'- Other tools that read that file will stop finding the keys. **Astra Live is one of them**: after this, enter its keys in Astra Live itself or set them as environment variables.',
			'- `/keys plain` moves everything back.',
			'',
			'To continue: `/keys secure confirm`',
		].join('\n');
	}
	if (action === 'secure' || action === 'plain') {
		const target = action === 'secure' ? 'keychain' : 'plain';
		try {
			const { moved, failed } = await moveCredentials(target);
			const where = target === 'keychain' ? 'secure storage' : '~/.astra/astra-cred.json';
			if (failed.length > 0) {
				return `⚠ Could not store ${failed.join(', ')} in ${where}, so every key stays where it was.`;
			}
			return moved.length > 0
				? `Moved to ${where}: ${moved.join(', ')}. New keys go there too.`
				: `No keys needed moving. New keys go to ${where}.`;
		} catch (err) {
			return `⚠ ${err instanceof Error ? err.message : String(err)} Nothing was changed.`;
		}
	}
	const config = loadConfig();
	const ids: string[] = [];
	for (const id of Object.keys({ ...config.providers, ...config.customProviders })) {
		if ((await getCredentialStore(id, config).get(id)) !== null) ids.push(id);
	}
	const usage = '`/keys secure` encrypts them with your operating system · `/keys plain` moves them back.';
	if (ids.length === 0) return `No API keys are saved yet. Add one with \`/config\`.\n\n${usage}`;
	return [
		'Where your API keys are saved:',
		...ids.map((id) => `- ${id}: ${getCredentialStorage(id, config) === 'keychain' ? 'secure storage' : '~/.astra/astra-cred.json (readable only by your account)'}`),
		'',
		usage,
	].join('\n');
}

// ---------- /provider ----------

async function providerCommand(action: string, rest: string): Promise<string> {
	if (action === 'remove' || action === 'delete') {
		return (await removeCustomProvider(rest))
			? `Removed provider "${rest}" and its saved key.`
			: `No custom provider "${rest}". Built-in providers cannot be removed.`;
	}
	const entries = Object.entries(loadConfig().customProviders ?? {});
	if (entries.length === 0) {
		return 'No custom providers yet. Run `/provider` to add any OpenAI- or Anthropic-compatible endpoint by its base URL.';
	}
	return [
		'Custom providers:',
		...entries.map(([id, p]) => `- **${id}** (${p.name}) — ${p.baseUrl} [${p.api}]${p.models.length > 0 ? ` · ${formatModelList(p.models)}` : ''}`),
		'',
		'Add or edit with `/provider`, remove with `/provider remove <id>`.',
	].join('\n');
}

// ---------- /effort, /status, /usage ----------

function effortCommand(level: string): string {
	const model = getActiveModelSummary();
	const note = !model.providerId
		? 'no active provider yet'
		: model.supportsEffort
			? `active for ${model.providerId}/${model.modelId}`
			: `${model.providerId}/${model.modelId} has no effort setting and uses its own default`;
	if (level === '') {
		return `Reasoning effort: ${getReasoningEffort()} (${note}).\nUsage: \`/effort auto | low | medium | high\``;
	}
	const parsed = ReasoningEffortSchema.safeParse(level);
	if (!parsed.success) return `Invalid effort "${level}". Choose one of: auto, low, medium, high.`;
	setReasoningEffort(parsed.data);
	return `Reasoning effort set to "${parsed.data}" (${note}).`;
}

function describeStatus(ctx: SharedCommandContext): string {
	const model = getActiveModelSummary();
	const config = loadConfig();
	const connected = ctx.mcpStatuses.filter((s) => s.state === 'connected');
	const tools = connected.reduce((sum, s) => sum + s.toolCount, 0);
	const trust = getProjectTrust(ctx.cwd);
	const running = backgroundProcesses.list().filter((p) => p.isRunning).length;
	return [
		'Astra Workspace Status:',
		`- Model: ${model.providerId && model.modelId ? `${model.providerId}/${model.modelId} (${formatTokens(model.contextWindow ?? 0)} context)` : 'unconfigured (run /config)'}`,
		...(model.vertexProject || model.vertexLocation
			? [`- Vertex GCP: project=${model.vertexProject ?? '(unset)'}, location=${model.vertexLocation ?? 'global'} (Google ADC)`]
			: []),
		`- Reasoning effort: ${model.supportsEffort ? getReasoningEffort() : 'n/a (uses model default)'}`,
		`- Workspace: ${ctx.cwd}`,
		`- Session: ${ctx.sessionId.slice(0, 8)} (${ctx.usage.turns} turns, ${ctx.usage.totalTokens.toLocaleString()} tokens)`,
		`- Context: ${ctx.hasSummary ? 'compacted working memory active' : 'full history'}`,
		`- Plan mode: ${ctx.planMode ? 'on (read-only)' : 'off'}`,
		`- Folder trust: ${trust.files.length === 0 ? 'nothing to trust' : trust.trusted ? 'trusted' : 'NOT trusted (run /trust)'}`,
		`- Command sandbox: ${getSandboxSupport().available ? (config.sandbox ?? 'off') : 'not available here'}`,
		`- Shell: ${getShell().label}`,
		`- Language server checks: ${isLspEnabled(ctx.cwd) ? 'on' : 'off'}`,
		`- Background commands: ${running} running`,
		`- Step limit: ${config.maxSteps ?? DEFAULT_MAX_STEPS} per turn`,
		`- Undo checkpoints: ${ctx.undoCount}`,
		`- MCP connectors: ${connected.length}/${ctx.mcpStatuses.length} connected (${tools} tools)`,
		`- Skills loaded: ${ctx.skillCount}`,
	].join('\n');
}

function describeUsage(ctx: SharedCommandContext): string {
	const { usage } = ctx;
	const cost = formatCostUsd(getSessionCostUsd(usage, getActiveModelSummary()));
	const cached = usage.cachedInputTokens ?? 0;
	return [
		'Session Token Usage:',
		`- Turns: ${usage.turns}`,
		`- Input tokens: ${usage.inputTokens.toLocaleString()}${cached > 0 ? ` (${cached.toLocaleString()} from cache)` : ''}`,
		`- Output tokens: ${usage.outputTokens.toLocaleString()}`,
		`- Total tokens: ${usage.totalTokens.toLocaleString()}`,
		`- Estimated cost: ${cost || 'unknown (no price listed for this model)'}`,
	].join('\n');
}
