import { useState, useCallback, useEffect, useRef } from 'react';
import { join } from 'node:path';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import type {
	AgentActivity,
	ConversationTurn,
	AppStatus,
	Segment,
	SessionUsage,
} from './agent/types.js';
import { AstraAgent } from './agent/AstraAgent.js';
import { compactConversation, shouldAutoCompact } from './agent/context.js';
import { buildProviderOptions } from './agent/effort.js';
import { formatAgentError } from './agent/errors.js';
import { getWorkspaceGitDiff } from './agent/gitDiff.js';
import { expandFileMentions, listWorkspaceFiles } from './agent/mentions.js';
import {
	buildActiveModel,
	getActiveModelSummary,
	NotConfiguredError,
	type ActiveModelSummary,
} from './agent/model.js';
import type {
	PermissionDecision,
	PermissionRequest,
} from './agent/permissions.js';
import {
	getReasoningEffort,
	loadConfig,
	ReasoningEffortSchema,
	setProviderModel,
	setReasoningEffort,
	type ReasoningEffort,
} from './config/config.js';
import { HELP_TEXT, parseSlashCommand } from './commands/index.js';
import { discoverCustomCommands, expandCustomCommand } from './commands/custom.js';
import { estimateCostUsd, formatCostUsd } from './agent/cost.js';
import {
	clearProjectMemory,
	deleteProjectMemory,
	loadProjectMemory,
	upsertProjectMemory,
} from './memory/index.js';
import { saveExportedSession } from './storage/export.js';
import { checkForUpdate } from './updater/index.js';
import { appendPromptHistory, loadPromptHistory } from './storage/promptHistory.js';
import { loadSession, saveSession } from './storage/sessions.js';
import { McpManager, type McpServerStatus } from './mcp/manager.js';
import {
	discoverSkills,
	GLOBAL_SKILLS_DIR,
	scaffoldSkill,
	type SkillInfo,
} from './skills/index.js';
import { ResponseView } from './components/ResponseView.js';
import { PromptInput } from './components/PromptInput.js';
import { ConfigWizard } from './components/ConfigWizard.js';
import { ModelPicker } from './components/ModelPicker.js';
import { SessionPicker } from './components/SessionPicker.js';
import { McpManagerModal } from './components/McpManagerModal.js';
import { PermissionPrompt } from './components/PermissionPrompt.js';
import { StatusBar } from './components/StatusBar.js';
import { ActivityIndicator } from './components/ActivityIndicator.js';
import { VoiceModePanel } from './components/VoiceModePanel.js';
import { speakInCli } from './voice/index.js';
import { closeSharedBrowserSession } from './agent/browser/BrowserSession.js';

const agent = new AstraAgent();
const mcpManager = new McpManager();

interface PendingPermission {
	request: PermissionRequest;
	resolve: (decision: PermissionDecision) => void;
}

const EMPTY_USAGE: SessionUsage = {
	inputTokens: 0,
	outputTokens: 0,
	totalTokens: 0,
	turns: 0,
};

export interface AppProps {
	openSessionPickerOnStart?: boolean;
	openVoiceModeOnStart?: boolean;
}

export function App({
	openSessionPickerOnStart = false,
	openVoiceModeOnStart = false,
}: AppProps = {}) {
	const { exit } = useApp();
	const { stdout } = useStdout();
	const cwd = process.cwd();

	const [status, setStatus] = useState<AppStatus>(
		openSessionPickerOnStart
			? 'selecting-session'
			: openVoiceModeOnStart
				? 'voice'
				: 'idle',
	);
	const voiceReturnRef = useRef<{ active: boolean; autoSpeak: boolean }>({
		active: openVoiceModeOnStart,
		autoSpeak: true,
	});
	const voiceSpeakAbortRef = useRef<AbortController | null>(null);
	const [sessionId, setSessionId] = useState<string>(() => crypto.randomUUID());
	const sessionCreatedAtRef = useRef<Date>(new Date());

	const [currentPrompt, setCurrentPrompt] = useState<string>('');
	const [activePrompt, setActivePrompt] = useState<string | null>(null);
	const [activity, setActivity] = useState<AgentActivity | null>(null);
	const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
	const [history, setHistory] = useState<ConversationTurn[]>([]);
	const [sessionKey, setSessionKey] = useState<number>(0);
	const [liveTurn, setLiveTurn] = useState<Segment[]>([]);
	const [promptHistory, setPromptHistory] = useState<string[]>(() => loadPromptHistory());
	const [compactedSummary, setCompactedSummary] = useState<string | undefined>(undefined);
	const [sessionUsage, setSessionUsage] = useState<SessionUsage>(EMPTY_USAGE);
	const [planMode, setPlanMode] = useState<boolean>(false);
	const [modelSummary, setModelSummary] = useState<ActiveModelSummary>(() =>
		getActiveModelSummary(),
	);
	const [effort, setEffort] = useState<ReasoningEffort>(() => getReasoningEffort());
	const [pendingPermission, setPendingPermission] = useState<PendingPermission | null>(null);
	const [updateNotice, setUpdateNotice] = useState<string | null>(null);
	const [mcpStatuses, setMcpStatuses] = useState<McpServerStatus[]>([]);
	const [skills, setSkills] = useState<SkillInfo[]>(() => discoverSkills({ cwd }));
	const [workspaceFiles, setWorkspaceFiles] = useState<string[]>(() =>
		listWorkspaceFiles(cwd),
	);

	const abortRef = useRef<AbortController | null>(null);

	const reloadMcp = useCallback(async (): Promise<McpServerStatus[]> => {
		const statuses = await mcpManager.connectAll(cwd);
		setMcpStatuses(statuses);
		return statuses;
	}, [cwd]);

	// Connect configured MCP servers on startup and close cleanly on unmount
	useEffect(() => {
		let active = true;
		void mcpManager.connectAll(cwd).then((statuses) => {
			if (active) setMcpStatuses(statuses);
		});
		return () => {
			active = false;
			void mcpManager.closeAll();
		};
	}, [cwd]);

	// Non-blocking background update check (24h cached)
	useEffect(() => {
		let active = true;
		void checkForUpdate().then((res) => {
			if (!active) return;
			if (res.status === 'update-available') {
				setUpdateNotice(
					`Update available: v${res.currentVersion} → v${res.latestVersion} — run "astra update"`,
				);
			}
		});
		return () => {
			active = false;
		};
	}, []);

	const appendNotice = useCallback((userPrompt: string, notice: string) => {
		setHistory((prev) => [
			...prev,
			{
				id: crypto.randomUUID(),
				userPrompt,
				agentResponse: notice,
				timestamp: new Date(),
				isSystemNotice: true,
			},
		]);
	}, []);

	const refreshModelSummary = useCallback(() => {
		setModelSummary(getActiveModelSummary());
	}, []);

	const startFreshSession = useCallback(() => {
		stdout.write('\x1b[2J\x1b[3J\x1b[H');
		setSessionId(crypto.randomUUID());
		sessionCreatedAtRef.current = new Date();
		setHistory([]);
		setCompactedSummary(undefined);
		setSessionUsage(EMPTY_USAGE);
		setSessionKey((k) => k + 1);
		setStatus('idle');
	}, [stdout]);

	const resumeSavedSession = useCallback(
		(targetSessionId: string) => {
			const loaded = loadSession(cwd, targetSessionId);
			if (loaded === null) {
				appendNotice('/resume', `Could not load session "${targetSessionId}".`);
				setStatus('idle');
				return;
			}
			stdout.write('\x1b[2J\x1b[3J\x1b[H');
			setSessionId(loaded.id);
			sessionCreatedAtRef.current = loaded.createdAt;
			setCompactedSummary(loaded.compactedSummary);
			setSessionUsage(loaded.usage);
			setHistory([
				...loaded.turns,
				{
					id: crypto.randomUUID(),
					userPrompt: '/resume',
					agentResponse: `Resumed session "${loaded.title}" (${loaded.usage.turns} turn${loaded.usage.turns === 1 ? '' : 's'}, ${loaded.usage.totalTokens.toLocaleString()} tokens).`,
					timestamp: new Date(),
					isSystemNotice: true,
				},
			]);
			setSessionKey((k) => k + 1);
			setStatus('idle');
		},
		[cwd, stdout, appendNotice],
	);

	const requestPermission = useCallback(
		(request: PermissionRequest): Promise<PermissionDecision> => {
			return new Promise<PermissionDecision>((resolve) => {
				setPendingPermission({ request, resolve });
			});
		},
		[],
	);

	const handlePermissionDecision = useCallback((decision: PermissionDecision) => {
		setPendingPermission((current) => {
			current?.resolve(decision);
			return null;
		});
	}, []);

	// Esc cancels active run, denies active permission prompt, or exits modal dialogs
	useInput((_input, key) => {
		if (!key.escape) return;

		if (pendingPermission !== null) {
			handlePermissionDecision('deny');
			return;
		}
		if (status === 'running') {
			abortRef.current?.abort();
			return;
		}
		if (
			status === 'configuring' ||
			status === 'selecting-model' ||
			status === 'selecting-session' ||
			status === 'managing-mcp'
		) {
			refreshModelSummary();
			setStatus('idle');
		}
	});

	const handleSubmit = useCallback(
		async (value: string) => {
			const trimmed = value.trim();
			if (trimmed === '' || status === 'running') return;

			setPromptHistory((prev) => appendPromptHistory(trimmed, prev));
			setCurrentPrompt('');

			// --- Slash commands & /<skill> invocation ---
			let promptToSend = trimmed;
			let displayPrompt = trimmed;
			let activatedSkillNotice: string | null = null;

			const cmd = parseSlashCommand(trimmed);
			if (cmd !== null) {
				switch (cmd.kind) {
					case 'help':
						appendNotice(trimmed, HELP_TEXT);
						return;

					case 'config':
						setStatus('configuring');
						return;

					case 'model': {
						if (cmd.modelId !== undefined) {
							const config = loadConfig();
							if (config.activeProvider === null) {
								appendNotice(trimmed, 'No active provider. Run /config first.');
								return;
							}
							setProviderModel(config.activeProvider, cmd.modelId, {
								saveAsCustom: true,
							});
							refreshModelSummary();
							appendNotice(
								trimmed,
								`Switched active model to "${config.activeProvider}/${cmd.modelId}" (saved locally).`,
							);
							return;
						}
						setStatus('selecting-model');
						return;
					}

					case 'effort': {
						if (cmd.level === undefined) {
							const activeName = modelSummary.providerId ?? 'none';
							const statusNote = modelSummary.providerId
								? modelSummary.supportsEffort
									? `active for "${activeName}"`
									: `not applicable for "${activeName}" (uses model default)`
								: 'no active provider yet';
							appendNotice(
								trimmed,
								`Current reasoning effort: ${effort} (${statusNote}).\n` +
									`Usage: /effort auto | low | medium | high\n` +
									`Supported natively on: Anthropic, OpenAI, Google Gemini, Google Vertex AI.`,
							);
							return;
						}

						const parsed = ReasoningEffortSchema.safeParse(cmd.level);
						if (!parsed.success) {
							appendNotice(
								trimmed,
								`Invalid effort "${cmd.level}". Choose one of: auto, low, medium, high.`,
							);
							return;
						}

						setReasoningEffort(parsed.data);
						setEffort(parsed.data);
						const applicability =
							modelSummary.providerId && !modelSummary.supportsEffort
								? `\nNote: "${modelSummary.providerId}" (openai-compatible) ignores effort settings and uses its own default.`
								: '';
						appendNotice(
							trimmed,
							`Reasoning effort set to "${parsed.data}" (saved to ~/.astra/config.json).${applicability}`,
						);
						return;
					}

					case 'mcp': {
						if (cmd.action === 'list') {
							if (mcpStatuses.length === 0) {
								appendNotice(
									trimmed,
									'No MCP servers configured. Run `/mcp` to add a local (stdio) or HTTP/HTTPS connector, or edit ~/.astra/mcp.json.',
								);
								return;
							}
							const lines = mcpStatuses.map((s) => {
								if (s.state === 'connected') {
									const tools =
										s.toolNames.length > 0 ? ` — ${s.toolNames.join(', ')}` : '';
									return `- ● ${s.name} [${s.transport}, ${s.scope}]: ${s.toolCount} tool(s)${tools}`;
								}
								if (s.state === 'disabled') {
									return `- ○ ${s.name} [${s.transport}, ${s.scope}]: disabled`;
								}
								return `- ✗ ${s.name} [${s.transport}, ${s.scope}]: ${s.error ?? 'connection error'}`;
							});
							appendNotice(trimmed, `MCP Servers & Connectors:\n${lines.join('\n')}`);
							return;
						}
						if (cmd.action === 'reload') {
							setStatus('running');
							try {
								const next = await reloadMcp();
								const connected = next.filter((s) => s.state === 'connected');
								const totalTools = connected.reduce((sum, s) => sum + s.toolCount, 0);
								appendNotice(
									trimmed,
									`Reloaded MCP servers: ${connected.length}/${next.length} connected (${totalTools} external tool${totalTools === 1 ? '' : 's'}).`,
								);
							} finally {
								setStatus('idle');
							}
							return;
						}
						setStatus('managing-mcp');
						return;
					}

					case 'skills': {
						if (cmd.action === 'reload') {
							const refreshed = discoverSkills({ cwd });
							setSkills(refreshed);
							appendNotice(
								trimmed,
								`Reloaded skills: found ${refreshed.length} skill${refreshed.length === 1 ? '' : 's'}.`,
							);
							return;
						}
						if (cmd.action === 'create') {
							if (!cmd.name) {
								appendNotice(trimmed, 'Usage: `/skills create <skill-name>`');
								return;
							}
							try {
								const created = scaffoldSkill(cmd.name);
								const refreshed = discoverSkills({ cwd });
								setSkills(refreshed);
								appendNotice(
									trimmed,
									`Created skill "${created.name}" at ${created.filePath}\nEdit that SKILL.md file, then invoke it with \`/${created.name}\`.`,
								);
							} catch (err) {
								appendNotice(trimmed, `⚠ ${formatAgentError(err)}`);
							}
							return;
						}
						if (skills.length === 0) {
							appendNotice(
								trimmed,
								`No skills found yet.\n` +
									`Create one with \`/skills create <name>\` or add SKILL.md files under:\n` +
									`- ${join(GLOBAL_SKILLS_DIR, '<name>', 'SKILL.md')}\n` +
									`- ${join(cwd, '.astra', 'skills', '<name>', 'SKILL.md')}`,
							);
							return;
						}
						const lines = skills.map(
							(s) => `- /${s.name} [${s.scope}] — ${s.description}`,
						);
						appendNotice(
							trimmed,
							`Installed Skills (${skills.length}):\n${lines.join('\n')}\n\nInvoke any skill with \`/<name> [instructions]\` or create a new one with \`/skills create <name>\`.`,
						);
						return;
					}

					case 'resume':
						setStatus('selecting-session');
						return;

					case 'new':
					case 'clear':
						startFreshSession();
						return;

					case 'usage': {
						const costUsd = estimateCostUsd(
							modelSummary.modelId,
							sessionUsage,
							modelSummary.providerId,
						);
						const costText = formatCostUsd(costUsd);
						appendNotice(
							trimmed,
							[
								'Session Token Usage:',
								`- Session ID: ${sessionId.slice(0, 8)}`,
								`- Turns: ${sessionUsage.turns}`,
								`- Input tokens: ${sessionUsage.inputTokens.toLocaleString()}`,
								`- Output tokens: ${sessionUsage.outputTokens.toLocaleString()}`,
								`- Total tokens: ${sessionUsage.totalTokens.toLocaleString()}`,
								...(costText ? [`- Estimated cost: ${costText}`] : []),
								...(planMode ? ['- Plan mode: ON (read-only)'] : []),
								...(compactedSummary ? ['- Context: compacted working memory active'] : []),
							].join('\n'),
						);
						return;
					}

					case 'permissions': {
						if (cmd.reset) {
							agent.permissions.resetSession();
							appendNotice(trimmed, 'Cleared all session-approved tool permissions.');
							return;
						}
						const allowed = agent.permissions.getSessionAllowed();
						appendNotice(
							trimmed,
							allowed.length === 0
								? 'No tools are currently session-approved. Use `/permissions reset` to clear after approving.'
								: `Session-approved tools: ${allowed.join(', ')}\nRun \`/permissions reset\` to clear.`,
						);
						return;
					}

					case 'undo': {
						const undone = agent.checkpoints.undoLast();
						if (!undone) {
							appendNotice(trimmed, 'Nothing to undo — no file edits recorded in this session.');
							return;
						}
						setWorkspaceFiles(listWorkspaceFiles(cwd));
						const lines: string[] = [
							`Reverted turn: "${undone.checkpoint.label}"`,
						];
						if (undone.restored.length > 0) {
							lines.push(`- Restored (${undone.restored.length}): ${undone.restored.join(', ')}`);
						}
						if (undone.removed.length > 0) {
							lines.push(`- Removed created file(s) (${undone.removed.length}): ${undone.removed.join(', ')}`);
						}
						if (undone.errors.length > 0) {
							lines.push(`- Errors: ${undone.errors.join('; ')}`);
						}
						lines.push(`Remaining undo checkpoints: ${agent.checkpoints.getCount()}`);
						appendNotice(trimmed, lines.join('\n'));
						return;
					}

					case 'diff':
						appendNotice(trimmed, getWorkspaceGitDiff(cwd));
						return;

					case 'steps': {
						const lastWithSteps = [...history]
							.reverse()
							.find(
								(t) =>
									!t.isSystemNotice &&
									t.segments?.some(
										(s) => s.type === 'tool-call' || s.type === 'tool-result' || s.type === 'notice',
									),
							);
						if (!lastWithSteps || !lastWithSteps.segments) {
							appendNotice(trimmed, 'No intermediate tool steps recorded in this session yet.');
							return;
						}
						const lines: string[] = [
							`### Working Steps for: "${lastWithSteps.userPrompt.slice(0, 72)}"`,
						];
						for (const seg of lastWithSteps.segments) {
							if (seg.type === 'tool-call') {
								lines.push(
									`- **${seg.toolName}** \`${seg.summary ?? JSON.stringify(seg.input)}\``,
								);
							} else if (seg.type === 'tool-result') {
								const snippet = seg.output.replace(/\s+/g, ' ').trim().slice(0, 220);
								lines.push(`  - ${seg.isError ? '**[error]** ' : ''}${snippet}`);
							} else if (seg.type === 'notice') {
								lines.push(`- _Note:_ ${seg.message}`);
							}
						}
						appendNotice(trimmed, lines.join('\n'));
						return;
					}

					case 'voice':
						voiceReturnRef.current = { active: true, autoSpeak: true };
						setStatus('voice');
						return;

					case 'plan': {
						if (cmd.action === 'approve') {
							setPlanMode(false);
							displayPrompt = trimmed;
							promptToSend =
								'The user approved your plan and exited Plan Mode. Execute the approved plan now step by step.';
							break;
						}
						const next =
							cmd.action === 'on'
								? true
								: cmd.action === 'off'
									? false
									: !planMode;
						setPlanMode(next);
						appendNotice(
							trimmed,
							next
								? 'Plan Mode ON (read-only) — Astra will inspect and draft a plan without editing files. Run `/plan approve` to execute or `/plan off` to exit.'
								: 'Plan Mode OFF — Astra can edit files and run commands normally.',
						);
						return;
					}

					case 'memory': {
						if (cmd.action === 'clear') {
							const count = clearProjectMemory(cwd);
							appendNotice(trimmed, `Cleared ${count} project memor${count === 1 ? 'y' : 'ies'}.`);
							return;
						}
						if (cmd.action === 'forget') {
							const key = (cmd.rest ?? '').trim();
							if (!key) {
								appendNotice(trimmed, 'Usage: /memory forget <key>');
								return;
							}
							const removed = deleteProjectMemory(cwd, key);
							appendNotice(
								trimmed,
								removed ? `Deleted project memory "${key}".` : `Memory "${key}" not found.`,
							);
							return;
						}
						if (cmd.action === 'add') {
							const raw = (cmd.rest ?? '').trim();
							const sepIdx = raw.indexOf(':');
							const key = sepIdx !== -1 ? raw.slice(0, sepIdx).trim() : raw.split(/\s+/)[0] ?? '';
							const val = sepIdx !== -1 ? raw.slice(sepIdx + 1).trim() : raw.slice(key.length).trim();
							if (!key || !val) {
								appendNotice(trimmed, 'Usage: /memory add <key>: <fact or preference>');
								return;
							}
							const saved = upsertProjectMemory(cwd, key, val);
							appendNotice(trimmed, `Saved project memory "${saved.key}": ${saved.content}`);
							return;
						}
						const entries = loadProjectMemory(cwd);
						if (entries.length === 0) {
							appendNotice(
								trimmed,
								'No project memories saved for this workspace yet. Use `/memory add <key>: <value>` or tell Astra "remember that ...".',
							);
							return;
						}
						appendNotice(
							trimmed,
							[
								`Project Memories (${entries.length}):`,
								...entries.map((e) => `- **${e.key}**: ${e.content}`),
							].join('\n'),
						);
						return;
					}

					case 'export': {
						const { filePath } = saveExportedSession({
							id: sessionId,
							cwd,
							createdAt: sessionCreatedAtRef.current,
							turns: history,
							compactedSummary,
							usage: sessionUsage,
							modelId: modelSummary.modelId,
							providerId: modelSummary.providerId,
						});
						appendNotice(trimmed, `Exported session transcript to \`${filePath}\`.`);
						return;
					}

					case 'status': {
						const connectedMcp = mcpStatuses.filter((s) => s.state === 'connected');
						const totalMcpTools = connectedMcp.reduce((sum, s) => sum + s.toolCount, 0);
						appendNotice(
							trimmed,
							[
								'Astra Workspace Status:',
								`- Model: ${modelSummary.providerId && modelSummary.modelId ? `${modelSummary.providerId}/${modelSummary.modelId}` : 'unconfigured (run /config)'}`,
								...(modelSummary.vertexProject || modelSummary.vertexLocation
									? [
											`- Vertex GCP: project=${modelSummary.vertexProject ?? '(unset)'}, location=${modelSummary.vertexLocation ?? 'global'} (Google ADC)`,
										]
									: []),
								`- Reasoning effort: ${modelSummary.supportsEffort ? effort : 'n/a (uses model default)'}`,
								`- Workspace: ${cwd}`,
								`- Session: ${sessionId.slice(0, 8)} (${sessionUsage.turns} turns, ${sessionUsage.totalTokens.toLocaleString()} tokens)`,
								`- Context: ${compactedSummary ? 'compacted working memory active' : 'standard'}`,
								`- Undo checkpoints: ${agent.checkpoints.getCount()}`,
								`- MCP connectors: ${connectedMcp.length}/${mcpStatuses.length} connected (${totalMcpTools} tools)`,
								`- Skills loaded: ${skills.length}`,
							].join('\n'),
						);
						return;
					}

					case 'compact': {
						const realTurns = history.filter((t) => !t.isSystemNotice);
						if (realTurns.length === 0) {
							appendNotice(trimmed, 'Nothing to compact yet.');
							return;
						}
						setStatus('running');
						setRunStartedAt(Date.now());
						setActivity({
							phase: 'connecting',
							step: 1,
							detail: 'Compacting conversation into working memory…',
						});
						const controller = new AbortController();
						abortRef.current = controller;
						try {
							const active = await buildActiveModel();
							const lowEffort = buildProviderOptions(active.sdkAdapter, 'low');
							const result = await compactConversation(history, active.model, {
								existingSummary: compactedSummary,
								focus: cmd.focus,
								providerOptions: lowEffort.providerOptions,
								signal: controller.signal,
							});

							const nextUsage: SessionUsage = result.usage
								? {
										inputTokens: sessionUsage.inputTokens + (result.usage.inputTokens ?? 0),
										outputTokens:
											sessionUsage.outputTokens + (result.usage.outputTokens ?? 0),
										totalTokens: sessionUsage.totalTokens + (result.usage.totalTokens ?? 0),
										turns: sessionUsage.turns,
									}
								: sessionUsage;

							const keptNote =
								result.keptTurns.length > 0
									? ` (kept last ${result.keptTurns.length} turn${result.keptTurns.length === 1 ? '' : 's'} verbatim)`
									: '';
							const noticeTurn: ConversationTurn = {
								id: crypto.randomUUID(),
								userPrompt: trimmed,
								agentResponse:
									`Compacted ${result.compactedTurnCount} turn(s): ` +
									`~${result.estimatedTokensBefore.toLocaleString()} → ~${result.estimatedTokensAfter.toLocaleString()} est. tokens ` +
									`(${result.savedPercent}% saved)${keptNote}\n\n${result.summary}`,
								usage: result.usage,
								timestamp: new Date(),
								isSystemNotice: true,
							};

							const nextHistory = [noticeTurn, ...result.keptTurns];
							stdout.write('\x1b[2J\x1b[3J\x1b[H');
							setCompactedSummary(result.summary);
							setHistory(nextHistory);
							setSessionUsage(nextUsage);
							setSessionKey((k) => k + 1);

							saveSession({
								id: sessionId,
								cwd,
								createdAt: sessionCreatedAtRef.current,
								turns: nextHistory,
								compactedSummary: result.summary,
								usage: nextUsage,
							});
						} catch (err) {
							appendNotice(trimmed, `⚠ Compaction failed: ${formatAgentError(err)}`);
						} finally {
							abortRef.current = null;
							setActivity(null);
							setRunStartedAt(null);
							setStatus('idle');
						}
						return;
					}

					case 'exit':
						void mcpManager.closeAll().finally(() => exit());
						return;

					case 'update': {
						setStatus('running');
						try {
							const res = await checkForUpdate({ force: true });
							if (res.status === 'update-available') {
								const msg = `Update available: v${res.currentVersion} → v${res.latestVersion} — exit and run \`astra update\``;
								setUpdateNotice(
									`Update available: v${res.currentVersion} → v${res.latestVersion} — run "astra update"`,
								);
								appendNotice(trimmed, msg);
							} else if (res.status === 'up-to-date') {
								appendNotice(trimmed, `Astra is up to date (v${res.currentVersion}).`);
							} else {
								appendNotice(trimmed, `Update check unavailable: ${res.reason}`);
							}
						} finally {
							setStatus('idle');
						}
						return;
					}

					case 'unknown': {
						const cmdName = cmd.raw.slice(1).toLowerCase();
						const customCmds = discoverCustomCommands(cwd);
						const matchedCustom = customCmds.find((c) => c.name === cmdName);
						if (matchedCustom) {
							displayPrompt = trimmed;
							activatedSkillNotice = `Ran custom command "/${matchedCustom.name}" (${matchedCustom.scope})`;
							promptToSend = expandCustomCommand(matchedCustom, cmd.args);
							break;
						}
						const matchedSkill = skills.find((s) => s.name === cmdName);
						if (matchedSkill) {
							displayPrompt = trimmed;
							activatedSkillNotice = `Loaded skill "/${matchedSkill.name}" (${matchedSkill.scope})`;
							promptToSend =
								`[Activated Skill: ${matchedSkill.name}]\n` +
								`Follow the instructions in this skill carefully:\n\n` +
								`${matchedSkill.body}\n\n` +
								(cmd.args
									? `User request: ${cmd.args}`
									: 'Proceed with this skill for the current workspace.');
							break;
						}
						appendNotice(
							trimmed,
							`Unknown command "${cmd.raw}". Type \`/\` to browse commands and skills, or run /help.`,
						);
						return;
					}
				}
			}

			// --- Expand @file mentions in prompt ---
			const mentionRes = expandFileMentions(promptToSend, cwd);
			promptToSend = mentionRes.prompt;

			const initialNotices: Segment[] = [];
			if (activatedSkillNotice) {
				initialNotices.push({ type: 'notice', message: activatedSkillNotice });
			}
			if (mentionRes.attachedFiles.length > 0) {
				initialNotices.push({
					type: 'notice',
					message: `Attached ${mentionRes.attachedFiles.length} file(s): ${mentionRes.attachedFiles.join(', ')}`,
				});
			}
			if (mentionRes.missingFiles.length > 0) {
				initialNotices.push({
					type: 'notice',
					message: `Could not attach: ${mentionRes.missingFiles.join(', ')}`,
				});
			}

			// --- Normal agent prompt (or activated /<skill>) ---
			setStatus('running');
			setActivePrompt(displayPrompt);
			setActivity({ phase: 'connecting', step: 1 });
			setRunStartedAt(Date.now());
			setLiveTurn(initialNotices);

			let active;
			try {
				active = await buildActiveModel();
			} catch (err) {
				const message =
					err instanceof NotConfiguredError
						? err.message
						: `Could not start the model: ${formatAgentError(err)}`;
				appendNotice(trimmed, message);
				setActivePrompt(null);
				setActivity(null);
				setRunStartedAt(null);
				setStatus('idle');
				return;
			}

			const controller = new AbortController();
			abortRef.current = controller;

			let workingHistory = history;
			let workingSummary = compactedSummary;
			let workingUsage = sessionUsage;

			try {
				// Auto-compact older turns when approaching context budget instead of silently dropping context
				if (shouldAutoCompact(workingHistory)) {
					setLiveTurn([
						{
							type: 'notice',
							message: 'Auto-compacting earlier turns to stay within context budget…',
						},
					]);
					const lowEffort = buildProviderOptions(active.sdkAdapter, 'low');
					const compacted = await compactConversation(workingHistory, active.model, {
						existingSummary: workingSummary,
						providerOptions: lowEffort.providerOptions,
						signal: controller.signal,
					});
					workingSummary = compacted.summary;
					workingHistory = compacted.keptTurns;
					if (compacted.usage) {
						workingUsage = {
							inputTokens: workingUsage.inputTokens + (compacted.usage.inputTokens ?? 0),
							outputTokens: workingUsage.outputTokens + (compacted.usage.outputTokens ?? 0),
							totalTokens: workingUsage.totalTokens + (compacted.usage.totalTokens ?? 0),
							turns: workingUsage.turns,
						};
					}
					setCompactedSummary(workingSummary);
					setLiveTurn([
						{
							type: 'notice',
							message: `Auto-compacted ${compacted.compactedTurnCount} older turn(s) (${compacted.savedPercent}% saved).`,
						},
					]);
				}

				const effortMapping = buildProviderOptions(active.sdkAdapter, effort);

				const output = await agent.run(
					{
						prompt: promptToSend,
						conversationHistory: workingHistory,
						compactedSummary: workingSummary,
						attachments: mentionRes.attachments.length > 0 ? mentionRes.attachments : undefined,
					},
					{
						model: active.model,
						providerOptions: effortMapping.providerOptions,
						mcp: mcpManager,
						skills,
						cwd,
						planMode,
						signal: controller.signal,
						onPermissionRequest: requestPermission,
						onActivity: setActivity,
						onToken: (delta) =>
							setLiveTurn((prev) => {
								const last = prev[prev.length - 1];
								if (last !== undefined && last.type === 'text') {
									return [...prev.slice(0, -1), { ...last, text: last.text + delta }];
								}
								return [...prev, { type: 'text', text: delta }];
							}),
						onEvent: (event) => setLiveTurn((prev) => [...prev, event]),
					},
				);

				const newTurn: ConversationTurn = {
					id: crypto.randomUUID(),
					userPrompt: displayPrompt,
					agentResponse: output.response,
					segments:
						initialNotices.length > 0
							? [...initialNotices, ...output.segments]
							: output.segments,
					usage: output.usage,
					durationMs: output.durationMs,
					timestamp: new Date(),
				};

				const nextHistory = [...workingHistory, newTurn];
				const nextUsage: SessionUsage = output.usage
					? {
							inputTokens: workingUsage.inputTokens + (output.usage.inputTokens ?? 0),
							outputTokens: workingUsage.outputTokens + (output.usage.outputTokens ?? 0),
							totalTokens: workingUsage.totalTokens + (output.usage.totalTokens ?? 0),
							turns: workingUsage.turns + 1,
						}
					: { ...workingUsage, turns: workingUsage.turns + 1 };

				setHistory(nextHistory);
				setSessionUsage(nextUsage);
				setWorkspaceFiles(listWorkspaceFiles(cwd));

				// Auto-persist session for this workspace folder
				saveSession({
					id: sessionId,
					cwd,
					createdAt: sessionCreatedAtRef.current,
					turns: nextHistory,
					compactedSummary: workingSummary,
					usage: nextUsage,
				});

				if (voiceReturnRef.current.active && voiceReturnRef.current.autoSpeak && output.response) {
					const speakAbort = new AbortController();
					voiceSpeakAbortRef.current = speakAbort;
					void speakInCli(output.response, { signal: speakAbort.signal }).finally(() => {
						if (voiceSpeakAbortRef.current === speakAbort) {
							voiceSpeakAbortRef.current = null;
						}
					});
				}
			} catch (err) {
				appendNotice(trimmed, `⚠ ${formatAgentError(err)}`);
			} finally {
				abortRef.current = null;
				setPendingPermission(null);
				setLiveTurn([]);
				setActivePrompt(null);
				setActivity(null);
				setRunStartedAt(null);
				setStatus(voiceReturnRef.current.active ? 'voice' : 'idle');
			}
		},
		[
			status,
			sessionId,
			history,
			compactedSummary,
			sessionUsage,
			modelSummary,
			effort,
			mcpStatuses,
			skills,
			cwd,
			stdout,
			appendNotice,
			refreshModelSummary,
			reloadMcp,
			requestPermission,
			startFreshSession,
			exit,
		],
	);

	return (
		<Box flexDirection="column" paddingX={1}>
			<ResponseView
				history={history}
				liveTurn={liveTurn}
				activePrompt={activePrompt}
				sessionKey={sessionKey}
			/>

			{status === 'running' && pendingPermission === null && (
				<ActivityIndicator activity={activity} startedAt={runStartedAt} />
			)}

			{pendingPermission !== null && (
				<PermissionPrompt
					request={pendingPermission.request}
					onDecision={handlePermissionDecision}
				/>
			)}

			{status !== 'configuring' &&
				status !== 'selecting-model' &&
				status !== 'selecting-session' &&
				status !== 'managing-mcp' &&
				status !== 'voice' &&
				pendingPermission === null && (
					<PromptInput
						value={currentPrompt}
						isDisabled={status === 'running'}
						promptHistory={promptHistory}
						skills={skills}
						workspaceFiles={workspaceFiles}
						onChange={setCurrentPrompt}
						onSubmit={handleSubmit}
					/>
				)}

			{status === 'configuring' && (
				<ConfigWizard
					onSaved={(notice) => {
						refreshModelSummary();
						if (notice) appendNotice('/config', notice);
						setStatus('idle');
					}}
					onCancel={() => {
						refreshModelSummary();
						setStatus('idle');
					}}
				/>
			)}

			{status === 'selecting-model' && (
				<ModelPicker
					onComplete={(msg) => {
						refreshModelSummary();
						appendNotice('/model', msg);
						setStatus('idle');
					}}
				/>
			)}

			{status === 'selecting-session' && (
				<SessionPicker
					cwd={cwd}
					currentSessionId={sessionId}
					onSelectSession={resumeSavedSession}
					onNewSession={startFreshSession}
				/>
			)}

			{status === 'managing-mcp' && (
				<McpManagerModal
					cwd={cwd}
					mcp={mcpManager}
					statuses={mcpStatuses}
					onReload={reloadMcp}
					onDone={(notice) => {
						if (notice) appendNotice('/mcp', notice);
						setStatus('idle');
					}}
				/>
			)}

			{status === 'voice' && pendingPermission === null && (
				<VoiceModePanel
					onTranscript={(text, autoSpeak) => {
						voiceSpeakAbortRef.current?.abort();
						voiceReturnRef.current = { active: true, autoSpeak };
						setStatus('idle');
						void handleSubmit(text);
					}}
					onExit={() => {
						voiceSpeakAbortRef.current?.abort();
						voiceReturnRef.current = { active: false, autoSpeak: false };
						void closeSharedBrowserSession();
						setStatus('idle');
					}}
				/>
			)}

			{updateNotice && (
				<Box marginTop={1}>
					<Text color="yellow">↑ {updateNotice}</Text>
				</Box>
			)}

			<StatusBar
				model={modelSummary}
				effort={effort}
				mcpConnectedCount={mcpStatuses.filter((s) => s.state === 'connected').length}
				cwd={cwd}
				usage={sessionUsage}
				status={status}
				hasSummary={compactedSummary !== undefined}
			/>
		</Box>
	);
}
