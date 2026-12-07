import { useState, useCallback, useEffect, useRef } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import type {
	AgentActivity,
	ConversationTurn,
	AppStatus,
	Segment,
	SessionUsage,
} from './agent/types.js';
import { AstraAgent } from './agent/AstraAgent.js';
import { compactConversation } from './agent/context.js';
import { buildProviderOptions } from './agent/effort.js';
import { formatAgentError } from './agent/errors.js';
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
import { checkForUpdate } from './updater/index.js';
import { ResponseView } from './components/ResponseView.js';
import { PromptInput } from './components/PromptInput.js';
import { ConfigWizard } from './components/ConfigWizard.js';
import { ModelPicker } from './components/ModelPicker.js';
import { PermissionPrompt } from './components/PermissionPrompt.js';
import { StatusBar } from './components/StatusBar.js';
import { ActivityIndicator } from './components/ActivityIndicator.js';

const agent = new AstraAgent();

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

export function App() {
	const { exit } = useApp();
	const { stdout } = useStdout();
	const cwd = process.cwd();

	const [status, setStatus] = useState<AppStatus>('idle');
	const [currentPrompt, setCurrentPrompt] = useState<string>('');
	const [activePrompt, setActivePrompt] = useState<string | null>(null);
	const [activity, setActivity] = useState<AgentActivity | null>(null);
	const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
	const [history, setHistory] = useState<ConversationTurn[]>([]);
	const [sessionKey, setSessionKey] = useState<number>(0);
	const [liveTurn, setLiveTurn] = useState<Segment[]>([]);
	const [promptHistory, setPromptHistory] = useState<string[]>([]);
	const [compactedSummary, setCompactedSummary] = useState<string | undefined>(undefined);
	const [sessionUsage, setSessionUsage] = useState<SessionUsage>(EMPTY_USAGE);
	const [modelSummary, setModelSummary] = useState<ActiveModelSummary>(() =>
		getActiveModelSummary(),
	);
	const [effort, setEffort] = useState<ReasoningEffort>(() => getReasoningEffort());
	const [pendingPermission, setPendingPermission] = useState<PendingPermission | null>(null);
	const [updateNotice, setUpdateNotice] = useState<string | null>(null);

	const abortRef = useRef<AbortController | null>(null);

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
		if (status === 'configuring' || status === 'selecting-model') {
			refreshModelSummary();
			setStatus('idle');
		}
	});

	const handleSubmit = useCallback(
		async (value: string) => {
			const trimmed = value.trim();
			if (trimmed === '' || status === 'running') return;

			setPromptHistory((prev) =>
				prev[prev.length - 1] === trimmed ? prev : [...prev, trimmed],
			);
			setCurrentPrompt('');

			// --- Slash commands ---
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
									`Supported natively on: Anthropic, OpenAI, Google Gemini.`,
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

					case 'clear':
						// Clear visible terminal + scrollback so Ink's remounted <Static> draws a single clean header
						stdout.write('\x1b[2J\x1b[3J\x1b[H');
						setHistory([]);
						setCompactedSummary(undefined);
						setSessionKey((k) => k + 1);
						return;

					case 'usage':
						appendNotice(
							trimmed,
							[
								'Session Token Usage:',
								`- Turns: ${sessionUsage.turns}`,
								`- Input tokens: ${sessionUsage.inputTokens.toLocaleString()}`,
								`- Output tokens: ${sessionUsage.outputTokens.toLocaleString()}`,
								`- Total tokens: ${sessionUsage.totalTokens.toLocaleString()}`,
								...(compactedSummary ? ['- Context: compacted summary active'] : []),
							].join('\n'),
						);
						return;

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

					case 'compact': {
						const realTurns = history.filter((t) => !t.isSystemNotice);
						if (realTurns.length === 0) {
							appendNotice(trimmed, 'Nothing to compact yet.');
							return;
						}
						setStatus('running');
						setRunStartedAt(Date.now());
						setActivity({ phase: 'connecting', step: 1 });
						const controller = new AbortController();
						abortRef.current = controller;
						try {
							const active = await buildActiveModel();
							const result = await compactConversation(history, active.model, {
								existingSummary: compactedSummary,
								signal: controller.signal,
							});
							stdout.write('\x1b[2J\x1b[3J\x1b[H');
							setCompactedSummary(result.summary);
							setHistory([
								{
									id: crypto.randomUUID(),
									userPrompt: trimmed,
									agentResponse: `Compacted ${realTurns.length} turn(s) into working memory:\n\n${result.summary}`,
									usage: result.usage,
									timestamp: new Date(),
									isSystemNotice: true,
								},
							]);
							setSessionKey((k) => k + 1);
							if (result.usage) {
								setSessionUsage((prev) => ({
									inputTokens: prev.inputTokens + (result.usage?.inputTokens ?? 0),
									outputTokens: prev.outputTokens + (result.usage?.outputTokens ?? 0),
									totalTokens: prev.totalTokens + (result.usage?.totalTokens ?? 0),
									turns: prev.turns,
								}));
							}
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
						exit();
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

					case 'unknown':
						appendNotice(
							trimmed,
							`Unknown command "${cmd.raw}". Type /help to see available commands.`,
						);
						return;
				}
			}

			// --- Normal agent prompt ---
			setStatus('running');
			setActivePrompt(trimmed);
			setActivity({ phase: 'connecting', step: 1 });
			setRunStartedAt(Date.now());
			setLiveTurn([]);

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

			const effortMapping = buildProviderOptions(active.sdkAdapter, effort);

			try {
				const output = await agent.run(
					{
						prompt: trimmed,
						conversationHistory: history,
						compactedSummary,
					},
					{
						model: active.model,
						providerOptions: effortMapping.providerOptions,
						cwd,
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

				setHistory((prev) => [
					...prev,
					{
						id: crypto.randomUUID(),
						userPrompt: trimmed,
						agentResponse: output.response,
						segments: output.segments,
						usage: output.usage,
						durationMs: output.durationMs,
						timestamp: new Date(),
					},
				]);

				if (output.usage) {
					setSessionUsage((prev) => ({
						inputTokens: prev.inputTokens + (output.usage?.inputTokens ?? 0),
						outputTokens: prev.outputTokens + (output.usage?.outputTokens ?? 0),
						totalTokens: prev.totalTokens + (output.usage?.totalTokens ?? 0),
						turns: prev.turns + 1,
					}));
				} else {
					setSessionUsage((prev) => ({ ...prev, turns: prev.turns + 1 }));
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
				setStatus('idle');
			}
		},
		[
			status,
			history,
			compactedSummary,
			sessionUsage,
			modelSummary,
			effort,
			cwd,
			stdout,
			appendNotice,
			refreshModelSummary,
			requestPermission,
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
				pendingPermission === null && (
					<PromptInput
						value={currentPrompt}
						isDisabled={status === 'running'}
						promptHistory={promptHistory}
						onChange={setCurrentPrompt}
						onSubmit={handleSubmit}
					/>
				)}

			{status === 'configuring' && <ConfigWizard onSaved={refreshModelSummary} />}

			{status === 'selecting-model' && (
				<ModelPicker
					onComplete={(msg) => {
						refreshModelSummary();
						appendNotice('/model', msg);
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
				cwd={cwd}
				usage={sessionUsage}
				status={status}
				hasSummary={compactedSummary !== undefined}
			/>
		</Box>
	);
}
