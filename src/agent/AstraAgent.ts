import {
	streamText,
	type LanguageModel,
	type ModelMessage,
	type ToolResultPart,
	type LanguageModelUsage,
} from 'ai';
import type { AgentInput, AgentOutput, AgentEvent, AgentActivity, Segment } from './types.js';
import type { SandboxMode } from '../config/config.js';
import { getSandboxSupport } from './sandbox.js';
import { isSandboxedCall } from './tools/bash.js';
import { buildSystemPrompt } from './systemPrompt.js';
import {
	buildModelTools,
	describeToolCall,
	dispatchRich,
	getTool,
	type RichToolOutput,
	type ToolContext,
} from './tools/index.js';
import {
	PermissionManager,
	type PermissionPromptHandler,
	type ToolPermissionCheck,
} from './permissions.js';
import { CheckpointManager } from './checkpoints.js';
import {
	buildBoundedMessages,
	clearOldToolOutputs,
	compactRunningTask,
	historyBudgetChars,
	measureChars,
	truncateForModel,
} from './context.js';
import type { StreamProviderOptions } from './effort.js';
import { AgentRunError, isContextOverflowError, isUnsupportedProviderOptionError } from './errors.js';
import type { McpManager } from '../mcp/manager.js';
import type { SkillInfo } from '../skills/index.js';

export interface RunOptions {
	model: LanguageModel;
	onToken: (delta: string) => void;
	onEvent?: (event: AgentEvent) => void;
	onActivity?: (activity: AgentActivity) => void;
	onPermissionRequest?: PermissionPromptHandler;
	providerOptions?: StreamProviderOptions;
	mcp?: McpManager;
	skills?: SkillInfo[];
	cwd?: string;
	signal?: AbortSignal;
	system?: string;
	maxSteps?: number;
	planMode?: boolean;
	/** "provider/model", used to replay earlier turns correctly. */
	modelRef?: string;
	/** Drop provider-specific parts when replaying earlier turns. */
	portableReplay?: boolean;
	contextWindow?: number;
	maxOutputTokens?: number;
	/** Mark prompt-cache breakpoints (Anthropic-format APIs need them set explicitly). */
	cacheBreakpoints?: boolean;
	sandbox?: SandboxMode;
}

export const DEFAULT_MAX_STEPS = 200;
const DEFAULT_CONTEXT_WINDOW = 128_000;
/** Shrink the conversation once a request would fill this share of the model's window. */
const CONTEXT_FULL_SHARE = 0.8;
const CHARS_PER_TOKEN = 4;
/** Built-in tool descriptions and schemas, sent with every request. */
const TOOL_SCHEMA_CHARS = 16_000;
/** Identical back-to-back calls allowed before the model is told it is going in circles. */
const MAX_REPEATED_CALLS = 3;
const CACHE_POINT = { anthropic: { cacheControl: { type: 'ephemeral' } } } as const;
const MAX_EVENT_PREVIEW = 240;

type ToolCallItem = Awaited<ReturnType<typeof streamText>['toolCalls']>[number];

interface StepResult {
	text: string;
	toolCalls: ToolCallItem[];
	usage: LanguageModelUsage;
	responseMessages: ModelMessage[];
	finishReason?: string;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) {
		return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
		};
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			(val) => {
				signal.removeEventListener('abort', onAbort);
				resolve(val);
			},
			(err) => {
				signal.removeEventListener('abort', onAbort);
				reject(err);
			},
		);
	});
}

function isAbortError(err: unknown): boolean {
	if (err instanceof Error) {
		return (
			err.name === 'AbortError' ||
			err.message.toLowerCase().includes('aborted') ||
			err.message.toLowerCase().includes('cancelled')
		);
	}
	return false;
}

export class AstraAgent {
	readonly permissions: PermissionManager;
	readonly checkpoints: CheckpointManager;

	constructor(
		permissions: PermissionManager = new PermissionManager(),
		checkpoints: CheckpointManager = new CheckpointManager(),
	) {
		this.permissions = permissions;
		this.checkpoints = checkpoints;
	}

	private async step(
		messages: ModelMessage[],
		options: RunOptions,
		providerOptions: StreamProviderOptions,
		systemPrompt: string,
		stepNum: number,
		onStepToken: (delta: string) => void,
	): Promise<StepResult> {
		let streamError: unknown;
		options.onActivity?.({ phase: 'connecting', step: stepNum + 1 });

		const result = streamText({
			model: options.model,
			system: options.cacheBreakpoints
				? { role: 'system', content: systemPrompt, providerOptions: CACHE_POINT }
				: systemPrompt,
			messages: options.cacheBreakpoints ? withCachePoints(messages) : messages,
			tools: buildModelTools(options.mcp?.getModelTools()),
			abortSignal: options.signal,
			...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
			...(providerOptions !== undefined ? { providerOptions } : {}),
			// Suppress AI SDK's default console.error dump and capture the real error cleanly
			onError: ({ error }) => {
				streamError = error;
			},
		});

		let text = '';
		let reasoningChars = 0;
		let reasoningTail = '';
		let activeToolName = '';
		let toolInputChars = 0;
		let lastActivityEmit = 0;
		const emitThrottled = (activity: AgentActivity, immediate = false) => {
			const now = Date.now();
			if (immediate || now - lastActivityEmit >= 120) {
				lastActivityEmit = now;
				options.onActivity?.(activity);
			}
		};

		if (result.fullStream !== undefined) {
			for await (const part of result.fullStream) {
				switch (part.type) {
					case 'text-delta':
						text += part.text;
						onStepToken(part.text);
						emitThrottled({ phase: 'streaming', chars: text.length });
						break;

					case 'reasoning-start':
						emitThrottled({ phase: 'reasoning', chars: reasoningChars }, true);
						break;

					case 'reasoning-delta': {
						reasoningChars += part.text.length;
						reasoningTail = (reasoningTail + part.text).slice(-140);
						const cleanPreview = reasoningTail.replace(/\s+/g, ' ').trim();
						emitThrottled({
							phase: 'reasoning',
							chars: reasoningChars,
							preview: cleanPreview.length > 90 ? `…${cleanPreview.slice(-90)}` : cleanPreview,
						});
						break;
					}

					case 'tool-input-start':
						activeToolName = part.toolName;
						toolInputChars = 0;
						emitThrottled(
							{ phase: 'preparing-tool', toolName: activeToolName, chars: 0 },
							true,
						);
						break;

					case 'tool-input-delta':
						toolInputChars += part.delta.length;
						emitThrottled({
							phase: 'preparing-tool',
							toolName: activeToolName || 'tool',
							chars: toolInputChars,
						});
						break;

					case 'error':
						streamError = part.error;
						break;
				}
			}
		} else {
			for await (const delta of result.textStream) {
				text += delta;
				onStepToken(delta);
				emitThrottled({ phase: 'streaming', chars: text.length });
			}
		}

		if (streamError !== undefined) {
			// Silence derived SDK promises that also reject when the stream fails
			void Promise.resolve(result.toolCalls).catch(() => {});
			void Promise.resolve(result.usage).catch(() => {});
			void Promise.resolve(result.responseMessages).catch(() => {});
			void Promise.resolve(result.finishReason).catch(() => {});
			throw streamError;
		}

		return {
			text,
			toolCalls: await result.toolCalls,
			usage: await result.usage,
			responseMessages: await result.responseMessages,
			finishReason: await result.finishReason,
		};
	}

	async run(input: AgentInput, options: RunOptions): Promise<AgentOutput> {
		const startTime = Date.now();
		const cwd = options.cwd ?? process.cwd();
		const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
		const connectedMcpServers = options.mcp
			?.getStatuses()
			.filter((s) => s.state === 'connected' && s.toolCount > 0)
			.map((s) => ({ name: s.name, toolCount: s.toolCount }));
		const availableSkills = options.skills?.map((s) => ({
			name: s.name,
			description: s.description,
		}));
		const sandbox =
			options.sandbox && options.sandbox !== 'off' && getSandboxSupport().available
				? options.sandbox
				: 'off';
		const systemPrompt =
			options.system ??
			buildSystemPrompt({
				cwd,
				planMode: options.planMode,
				connectedMcpServers,
				availableSkills,
				sandbox,
			});
		const contextWindow = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;

		let messages = buildBoundedMessages(input.conversationHistory, input.prompt, {
			compactedSummary: input.compactedSummary,
			attachments: input.attachments,
			maxChars: historyBudgetChars(contextWindow),
			modelRef: options.modelRef,
			portable: options.portableReplay,
		});
		let turnStart = messages.length - 1;
		let compactedSummary: string | undefined;

		const segments: Segment[] = [];
		let stepText = '';
		const pushToken = (delta: string) => {
			stepText += delta;
			const last = segments[segments.length - 1];
			if (last !== undefined && last.type === 'text') {
				last.text += delta;
			} else {
				segments.push({ type: 'text', text: delta });
			}
			options.onToken(delta);
		};
		const pushEvent = (event: AgentEvent) => {
			segments.push(event);
			options.onEvent?.(event);
		};

		let usage: LanguageModelUsage | undefined;
		const countUsage = (extra: LanguageModelUsage | undefined) => {
			if (extra) usage = usage === undefined ? extra : addUsage(usage, extra);
		};
		let lastText = '';
		let activeProviderOptions = options.providerOptions;

		const finish = (response: string, extra: Partial<AgentOutput> = {}): AgentOutput => ({
			response,
			segments,
			durationMs: Date.now() - startTime,
			usage,
			messages: messages.slice(turnStart),
			...(compactedSummary !== undefined ? { compactedSummary } : {}),
			...extra,
		});

		// ---- Context size ----
		const overheadChars =
			systemPrompt.length + measureChars(options.mcp?.getModelTools() ?? {}) + TOOL_SCHEMA_CHARS;
		/** Real tokens per estimated token, learned from the provider's own count. */
		let calibration = 1;
		const estimateRequestTokens = () =>
			((measureChars(messages) + overheadChars) / CHARS_PER_TOKEN) * calibration;

		const shrinkContext = async (force: boolean): Promise<void> => {
			const limit = contextWindow * CONTEXT_FULL_SHARE;
			if (!force && estimateRequestTokens() < limit) return;
			const quarterWindow = contextWindow * 0.25 * CHARS_PER_TOKEN;
			messages = clearOldToolOutputs(messages, quarterWindow);
			if (!force && estimateRequestTokens() < limit * 0.75) {
				pushEvent({ type: 'notice', message: 'Context was filling up — cleared old tool output.' });
				return;
			}
			options.onActivity?.({
				phase: 'connecting',
				step: 0,
				detail: 'Context is nearly full — summarizing earlier work…',
			});
			const compacted = await compactRunningTask(messages, turnStart, quarterWindow, options.model, {
				providerOptions: activeProviderOptions,
				signal: options.signal,
				contextWindow,
				maxOutputTokens: options.maxOutputTokens,
			});
			if (!compacted) return;
			countUsage(compacted.usage);
			({ messages, turnStart, summary: compactedSummary } = compacted);
			pushEvent({
				type: 'notice',
				message: 'Context was nearly full — summarized earlier work and continued.',
			});
		};

		/** One model call, recovering from the two failures Astra can fix by itself. */
		const runStep = async (stepNum: number): Promise<StepResult> => {
			let hasShrunk = false;
			for (;;) {
				stepText = '';
				try {
					return await this.step(
						messages,
						options,
						activeProviderOptions,
						systemPrompt,
						stepNum,
						pushToken,
					);
				} catch (err) {
					if (activeProviderOptions !== undefined && isUnsupportedProviderOptionError(err)) {
						activeProviderOptions = undefined;
						pushEvent({
							type: 'notice',
							message:
								'Reasoning effort is not supported by this model — retrying with model defaults.',
						});
					} else if (!hasShrunk && isContextOverflowError(err)) {
						hasShrunk = true;
						await shrinkContext(true);
					} else {
						throw err;
					}
				}
			}
		};

		// ---- Tools ----
		const authorize = (toolName: string, toolInput: unknown) => {
			const def = getTool(toolName);
			const isReadOnly = def?.readOnly ?? false;
			if (options.planMode && !isReadOnly) {
				return Promise.resolve({
					allowed: false,
					reason: `Plan Mode is active (read-only). Tool "${toolName}" is blocked until the user approves the plan.`,
				});
			}
			return this.permissions.authorize(
				this.describePermission(toolName, toolInput, cwd, sandbox),
				options.onPermissionRequest,
			);
		};
		const toolCtx: ToolContext = {
			cwd,
			signal: options.signal,
			model: options.model,
			sandbox,
			planMode: options.planMode,
			maxOutputTokens: options.maxOutputTokens,
			authorize,
			onUsage: countUsage,
			onBeforeFileModify: (absPath) => this.checkpoints.recordBeforeWrite(absPath),
			onProgress: (detail) => {
				options.onActivity?.({ phase: 'running-tool', toolName: 'subagent', summary: detail });
			},
		};
		let lastCall = '';
		let repeats = 0;
		const isStuck = (call: ToolCallItem): boolean => {
			const signature = `${call.toolName}\0${JSON.stringify(call.input)}`;
			repeats = signature === lastCall ? repeats + 1 : 0;
			lastCall = signature;
			// Polling a background command is meant to look the same every time.
			return repeats >= MAX_REPEATED_CALLS && call.toolName !== 'process';
		};

		this.checkpoints.beginTurn(input.prompt);
		try {
			for (let stepNum = 0; stepNum < maxSteps; stepNum++) {
				if (options.signal?.aborted) {
					return finish(lastText || '(Cancelled by user.)', { aborted: true });
				}

				await shrinkContext(false);
				const estimated = (measureChars(messages) + overheadChars) / CHARS_PER_TOKEN;
				const step = await runStep(stepNum);
				countUsage(step.usage);
				if (step.usage?.inputTokens) {
					calibration = Math.min(3, Math.max(0.5, step.usage.inputTokens / estimated));
				}
				if (step.text !== '') lastText = step.text;
				if (step.finishReason === 'length') {
					pushEvent({
						type: 'notice',
						message: 'The reply was cut off at the model’s output limit. Ask it to continue.',
					});
				}

				if (step.toolCalls.length === 0) {
					messages.push(...step.responseMessages);
					return finish(step.text);
				}

				const toolResults: ToolResultPart[] = [];
				try {
					await this.executeToolCalls(step.toolCalls, toolResults, {
						ctx: toolCtx,
						authorize,
						isStuck,
						emit: pushEvent,
						onActivity: options.onActivity,
						mcp: options.mcp,
					});
				} finally {
					// Also when cancelled half-way: the work done so far must stay in the record.
					const answered = new Set(toolResults.map((r) => r.toolCallId));
					for (const call of step.toolCalls) {
						if (answered.has(call.toolCallId)) continue;
						toolResults.push(
							buildToolResultPart(
								call.toolCallId,
								call.toolName,
								'Error: Cancelled by the user. It may have partly run, so check before repeating it.',
							),
						);
					}
					messages.push(...step.responseMessages, { role: 'tool', content: toolResults });
				}
				messages = pruneOlderToolImages(messages, 2);
			}

			return finish(
				lastText ||
					`(Stopped: reached the ${maxSteps}-step tool limit. Say "continue" to go on, or raise maxSteps in ~/.astra/config.json.)`,
			);
		} catch (err) {
			if (options.signal?.aborted || isAbortError(err)) {
				return finish(stepText || lastText || '(Cancelled by user.)', { aborted: true });
			}
			if (segments.some((seg) => seg.type === 'tool-result')) {
				throw new AgentRunError(err, finish(stepText || lastText));
			}
			throw err;
		} finally {
			this.checkpoints.commitTurn();
		}
	}

	private describePermission(
		toolName: string,
		input: unknown,
		cwd: string,
		sandbox: SandboxMode,
	): ToolPermissionCheck {
		const def = getTool(toolName);
		return {
			toolName,
			// Tools Astra does not define come from MCP servers and always need approval.
			requiresPermission: def ? (def.requiresPermission ?? false) : true,
			readOnly: def?.readOnly ?? false,
			input,
			summary: describeToolCall(toolName, input),
			cwd,
			sandboxed: toolName === 'bash' && isSandboxedCall(input, sandbox),
		};
	}

	/**
	 * Executes a step's tool calls, running consecutive safe read-only calls in parallel
	 * and permission-gated or mutating calls in order. Results are added to `results` as
	 * they arrive, so a cancelled step still reports what finished.
	 */
	private async executeToolCalls(
		calls: ToolCallItem[],
		results: ToolResultPart[],
		run: {
			ctx: ToolContext;
			authorize: (toolName: string, input: unknown) => Promise<{ allowed: boolean; reason?: string }>;
			isStuck: (call: ToolCallItem) => boolean;
			emit: (event: AgentEvent) => void;
			onActivity?: (activity: AgentActivity) => void;
			mcp?: McpManager;
		},
	): Promise<void> {
		const { ctx } = run;
		const announce = (call: ToolCallItem) => {
			const summary = describeToolCall(call.toolName, call.input);
			run.emit({ type: 'tool-call', toolName: call.toolName, input: call.input, summary });
			run.onActivity?.({ phase: 'running-tool', toolName: call.toolName, summary });
		};
		const record = (call: ToolCallItem, rich: RichToolOutput) => {
			run.emit({
				type: 'tool-result',
				toolName: call.toolName,
				output: formatPreview(rich.text),
				isError: /^Error\b/.test(rich.text),
				...(rich.images && rich.images.length > 0 ? { images: rich.images } : {}),
			});
			results.push(
				buildToolResultPart(call.toolCallId, call.toolName, truncateForModel(rich.text), rich.images),
			);
		};
		const canRunInParallel = (call: ToolCallItem): boolean =>
			getTool(call.toolName)?.parallelSafe === true &&
			this.permissions.evaluate(
				this.describePermission(call.toolName, call.input, ctx.cwd, ctx.sandbox ?? 'off'),
			) === null;
		const stuckResult: RichToolOutput = {
			text: 'Error: You have made this exact call several times in a row with the same result. Try a different approach, or tell the user what is blocking you.',
		};

		let i = 0;
		while (i < calls.length) {
			if (ctx.signal?.aborted) return;

			if (canRunInParallel(calls[i]!)) {
				const batch: Array<{ call: ToolCallItem; stuck: boolean }> = [];
				while (i < calls.length && canRunInParallel(calls[i]!)) {
					const call = calls[i++]!;
					batch.push({ call, stuck: run.isStuck(call) });
				}
				for (const { call } of batch) announce(call);
				const outputs = await raceWithAbort(
					Promise.all(
						batch.map(({ call, stuck }) =>
							stuck ? stuckResult : dispatchRich(call.toolName, call.input, ctx),
						),
					),
					ctx.signal,
				);
				batch.forEach(({ call }, j) => record(call, outputs[j] ?? { text: '' }));
				continue;
			}

			const call = calls[i++]!;
			announce(call);
			if (run.isStuck(call)) {
				record(call, stuckResult);
				continue;
			}
			const isMcp = getTool(call.toolName) === undefined && run.mcp?.hasTool(call.toolName);
			if (getTool(call.toolName) === undefined && !isMcp) {
				record(call, { text: `Error: unknown tool "${call.toolName}".` });
				continue;
			}
			const auth = await run.authorize(call.toolName, call.input);
			if (!auth.allowed) {
				record(call, { text: `Error: ${auth.reason ?? 'Permission denied.'}` });
			} else if (isMcp) {
				record(call, { text: await run.mcp!.callTool(call.toolName, call.input, ctx.signal) });
			} else {
				record(call, await raceWithAbort(dispatchRich(call.toolName, call.input, ctx), ctx.signal));
			}
		}
	}
}

/**
 * Caches the whole conversation so far: one point on the newest message and one on the
 * previous step, so each request reuses what the last one stored.
 */
function withCachePoints(messages: ModelMessage[]): ModelMessage[] {
	const marked = [...messages];
	const last = marked.length - 1;
	let previous = last - 1;
	while (previous >= 0 && marked[previous]!.role === 'assistant') previous--;
	for (const index of [last, previous]) {
		const message = marked[index];
		if (!message) continue;
		marked[index] = {
			...message,
			providerOptions: { ...message.providerOptions, ...CACHE_POINT },
		} as ModelMessage;
	}
	return marked;
}

function buildToolResultPart(
	toolCallId: string,
	toolName: string,
	modelOutput: string,
	images?: RichToolOutput['images'],
): ToolResultPart {
	if (images && images.length > 0) {
		return {
			type: 'tool-result',
			toolCallId,
			toolName,
			output: {
				type: 'content',
				value: [
					{ type: 'text', text: modelOutput },
					...images.map((img) => ({
						type: 'file' as const,
						data: { type: 'data' as const, data: img.base64 },
						mediaType: img.mediaType,
					})),
				],
			},
		};
	}
	return {
		type: 'tool-result',
		toolCallId,
		toolName,
		output: { type: 'text', value: modelOutput },
	};
}

/**
 * Keeps only the most recent `keepRecent` multimodal tool-result images in the
 * active agent loop so repeated browser/desktop screenshots don't blow up context.
 */
function pruneOlderToolImages(messages: ModelMessage[], keepRecent: number): ModelMessage[] {
	const out = [...messages];
	let seen = 0;
	for (let m = out.length - 1; m >= 0; m--) {
		const msg = out[m]!;
		if (msg.role !== 'tool') continue;
		if (!msg.content.some((p) => p.type === 'tool-result' && p.output.type === 'content')) continue;
		// Copy before changing: these messages may also belong to the saved history.
		const content = [...msg.content];
		for (let p = content.length - 1; p >= 0; p--) {
			const part = content[p]!;
			if (part.type !== 'tool-result' || part.output.type !== 'content') continue;
			const value = [...part.output.value];
			for (let v = value.length - 1; v >= 0; v--) {
				if (value[v]!.type !== 'file') continue;
				seen++;
				if (seen > keepRecent) {
					value[v] = { type: 'text', text: '[earlier screenshot omitted to save context]' };
				}
			}
			content[p] = { ...part, output: { ...part.output, value } };
		}
		out[m] = { ...msg, content };
	}
	return out;
}

function formatPreview(output: string): string {
	const firstLine = output.replace(/\r/g, '').trim();
	return firstLine.length > MAX_EVENT_PREVIEW
		? `${firstLine.slice(0, MAX_EVENT_PREVIEW)}… (${output.length} chars)`
		: firstLine;
}

function addUsage(a: LanguageModelUsage, b: LanguageModelUsage): LanguageModelUsage {
	const sum = (x: number | undefined, y: number | undefined) => (x ?? 0) + (y ?? 0);
	return {
		...b,
		inputTokens: sum(a.inputTokens, b.inputTokens),
		outputTokens: sum(a.outputTokens, b.outputTokens),
		totalTokens: sum(a.totalTokens, b.totalTokens),
		inputTokenDetails: {
			noCacheTokens: sum(a.inputTokenDetails?.noCacheTokens, b.inputTokenDetails?.noCacheTokens),
			cacheReadTokens: sum(a.inputTokenDetails?.cacheReadTokens, b.inputTokenDetails?.cacheReadTokens),
			cacheWriteTokens: sum(
				a.inputTokenDetails?.cacheWriteTokens,
				b.inputTokenDetails?.cacheWriteTokens,
			),
		},
		outputTokenDetails: {
			textTokens: sum(a.outputTokenDetails?.textTokens, b.outputTokenDetails?.textTokens),
			reasoningTokens: sum(
				a.outputTokenDetails?.reasoningTokens,
				b.outputTokenDetails?.reasoningTokens,
			),
		},
	};
}
