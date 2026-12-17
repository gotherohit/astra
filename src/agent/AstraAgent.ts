import {
	streamText,
	type LanguageModel,
	type ModelMessage,
	type ToolResultPart,
	type LanguageModelUsage,
} from 'ai';
import type { AgentInput, AgentOutput, AgentEvent, AgentActivity, Segment } from './types.js';
import { buildSystemPrompt } from './systemPrompt.js';
import {
	buildModelTools,
	describeToolCall,
	dispatchRich,
	getTool,
	type RichToolOutput,
	type ToolContext,
} from './tools/index.js';
import { PermissionManager, type PermissionPromptHandler } from './permissions.js';
import { CheckpointManager } from './checkpoints.js';
import { buildBoundedMessages, truncateForModel } from './context.js';
import type { StreamProviderOptions } from './effort.js';
import { isUnsupportedProviderOptionError } from './errors.js';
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
}

const DEFAULT_MAX_STEPS = 50;
const MAX_EVENT_PREVIEW = 240;

type ToolCallItem = Awaited<ReturnType<typeof streamText>['toolCalls']>[number];

interface StepResult {
	text: string;
	toolCalls: ToolCallItem[];
	usage: LanguageModelUsage;
	responseMessages: ModelMessage[];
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
			system: systemPrompt,
			messages,
			tools: buildModelTools(options.mcp?.getModelTools()),
			abortSignal: options.signal,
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
			throw streamError;
		}

		return {
			text,
			toolCalls: await result.toolCalls,
			usage: await result.usage,
			responseMessages: await result.responseMessages,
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
		const systemPrompt =
			options.system ??
			buildSystemPrompt({
				cwd,
				planMode: options.planMode,
				connectedMcpServers,
				availableSkills,
			});

		const messages = buildBoundedMessages(input.conversationHistory, input.prompt, {
			compactedSummary: input.compactedSummary,
			attachments: input.attachments,
		});

		const segments: Segment[] = [];
		const pushToken = (delta: string) => {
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
		let lastText = '';
		let activeProviderOptions = options.providerOptions;
		this.checkpoints.beginTurn(input.prompt);

		try {
			for (let stepNum = 0; stepNum < maxSteps; stepNum++) {
				if (options.signal?.aborted) {
					return {
						response: lastText || '(Cancelled by user.)',
						segments,
						durationMs: Date.now() - startTime,
						usage,
						aborted: true,
					};
				}

				let step: StepResult;
				try {
					step = await this.step(
						messages,
						options,
						activeProviderOptions,
						systemPrompt,
						stepNum,
						pushToken,
					);
				} catch (err) {
					if (
						activeProviderOptions !== undefined &&
						isUnsupportedProviderOptionError(err)
					) {
						activeProviderOptions = undefined;
						pushEvent({
							type: 'notice',
							message:
								'Reasoning effort is not supported by this model — retrying with model defaults.',
						});
						step = await this.step(
							messages,
							options,
							undefined,
							systemPrompt,
							stepNum,
							pushToken,
						);
					} else {
						throw err;
					}
				}
				usage = usage === undefined ? step.usage : addUsage(usage, step.usage);
				if (step.text !== '') {
					lastText = step.text;
				}

				if (step.toolCalls.length === 0) {
					return {
						response: step.text,
						segments,
						durationMs: Date.now() - startTime,
						usage,
					};
				}

				const toolCtx: ToolContext = {
					cwd,
					signal: options.signal,
					model: options.model,
					onBeforeFileModify: (absPath) => this.checkpoints.recordBeforeWrite(absPath),
					onProgress: (detail) => {
						options.onActivity?.({
							phase: 'running-tool',
							toolName: 'subagent',
							summary: detail,
						});
					},
				};
				const toolResults = await this.executeToolCalls(
					step.toolCalls,
					toolCtx,
					options.onPermissionRequest,
					pushEvent,
					options.onActivity,
					options.mcp,
					options.planMode ?? false,
				);

				messages.push(...step.responseMessages);
				messages.push({ role: 'tool', content: toolResults });
				pruneOlderToolImages(messages, 2);
			}

			return {
				response: lastText || `(Stopped: reached the ${maxSteps}-step tool limit.)`,
				segments,
				durationMs: Date.now() - startTime,
				usage,
			};
		} catch (err) {
			if (options.signal?.aborted || isAbortError(err)) {
				return {
					response: lastText || '(Cancelled by user.)',
					segments,
					durationMs: Date.now() - startTime,
					usage,
					aborted: true,
				};
			}
			throw err;
		} finally {
			this.checkpoints.commitTurn();
		}
	}

	/**
	 * Executes a step's tool calls, running consecutive safe read-only calls in parallel
	 * and running permission-gated or mutating calls sequentially in order.
	 */
	private async executeToolCalls(
		calls: ToolCallItem[],
		ctx: ToolContext,
		promptHandler: PermissionPromptHandler | undefined,
		emit: (event: AgentEvent) => void,
		onActivity?: (activity: AgentActivity) => void,
		mcp?: McpManager,
		planMode = false,
	): Promise<ToolResultPart[]> {
		const results: ToolResultPart[] = [];

		const canRunInParallel = (call: ToolCallItem): boolean => {
			const def = getTool(call.toolName);
			if (def === undefined || !def.parallelSafe) return false;
			const summary = describeToolCall(call.toolName, call.input);
			const needsPrompt =
				this.permissions.evaluate({
					toolName: call.toolName,
					requiresPermission: def.requiresPermission ?? false,
					readOnly: def.readOnly ?? false,
					input: call.input,
					summary,
					cwd: ctx.cwd,
				}) !== null;
			return !needsPrompt;
		};

		let i = 0;
		while (i < calls.length) {
			if (ctx.signal?.aborted) {
				const cancelledCall = calls[i]!;
				results.push({
					type: 'tool-result',
					toolCallId: cancelledCall.toolCallId,
					toolName: cancelledCall.toolName,
					output: { type: 'text', value: 'Error: Cancelled by user.' },
				});
				i++;
				continue;
			}

			// Batch consecutive parallel-safe, pre-authorized calls
			if (canRunInParallel(calls[i]!)) {
				const batch: ToolCallItem[] = [];
				while (i < calls.length && canRunInParallel(calls[i]!)) {
					batch.push(calls[i]!);
					i++;
				}

				for (const call of batch) {
					const summary = describeToolCall(call.toolName, call.input);
					emit({
						type: 'tool-call',
						toolName: call.toolName,
						input: call.input,
						summary,
					});
					onActivity?.({ phase: 'running-tool', toolName: call.toolName, summary });
				}

				const outputs = await raceWithAbort(
					Promise.all(batch.map((call) => dispatchRich(call.toolName, call.input, ctx))),
					ctx.signal,
				);

				for (let j = 0; j < batch.length; j++) {
					const call = batch[j]!;
					const rich = outputs[j] ?? { text: '' };
					const modelOutput = truncateForModel(rich.text);
					emit({
						type: 'tool-result',
						toolName: call.toolName,
						output: formatPreview(rich.text),
						isError: rich.text.startsWith('Error:'),
						...(rich.images && rich.images.length > 0 ? { images: rich.images } : {}),
					});
					results.push(buildToolResultPart(call.toolCallId, call.toolName, modelOutput, rich.images));
				}
				continue;
			}

			// Sequential execution (permission-gated or mutating)
			const call = calls[i]!;
			i++;

			const def = getTool(call.toolName);
			const summary = describeToolCall(call.toolName, call.input);
			emit({
				type: 'tool-call',
				toolName: call.toolName,
				input: call.input,
				summary,
			});
			onActivity?.({ phase: 'running-tool', toolName: call.toolName, summary });

			let rich: RichToolOutput;
			if (planMode && (def === undefined || !def.readOnly)) {
				rich = {
					text: `Error: Plan Mode is active (read-only). Tool "${call.toolName}" is blocked until the user approves the plan.`,
				};
			} else if (def !== undefined) {
				const auth = await this.permissions.authorize(
					{
						toolName: call.toolName,
						requiresPermission: def.requiresPermission ?? false,
						readOnly: def.readOnly ?? false,
						input: call.input,
						summary,
						cwd: ctx.cwd,
					},
					promptHandler,
				);
				if (!auth.allowed) {
					rich = { text: `Error: ${auth.reason ?? 'Permission denied.'}` };
				} else {
					rich = await raceWithAbort(dispatchRich(call.toolName, call.input, ctx), ctx.signal);
				}
			} else if (mcp?.hasTool(call.toolName)) {
				const auth = await this.permissions.authorize(
					{
						toolName: call.toolName,
						requiresPermission: true,
						readOnly: false,
						input: call.input,
						summary,
						cwd: ctx.cwd,
					},
					promptHandler,
				);
				if (!auth.allowed) {
					rich = { text: `Error: ${auth.reason ?? 'Permission denied.'}` };
				} else {
					rich = { text: await mcp.callTool(call.toolName, call.input, ctx.signal) };
				}
			} else {
				rich = await dispatchRich(call.toolName, call.input, ctx);
			}

			const modelOutput = truncateForModel(rich.text);
			emit({
				type: 'tool-result',
				toolName: call.toolName,
				output: formatPreview(rich.text),
				isError: rich.text.startsWith('Error:'),
				...(rich.images && rich.images.length > 0 ? { images: rich.images } : {}),
			});
			results.push(buildToolResultPart(call.toolCallId, call.toolName, modelOutput, rich.images));
		}

		return results;
	}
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
function pruneOlderToolImages(messages: ModelMessage[], keepRecent: number): void {
	let seen = 0;
	for (let m = messages.length - 1; m >= 0; m--) {
		const msg = messages[m];
		if (!msg || msg.role !== 'tool' || !Array.isArray(msg.content)) continue;
		for (let p = msg.content.length - 1; p >= 0; p--) {
			const part = msg.content[p];
			if (!part || part.type !== 'tool-result') continue;
			const out = part.output;
			if (out.type !== 'content' || !Array.isArray(out.value)) continue;
			for (let v = out.value.length - 1; v >= 0; v--) {
				const item = out.value[v];
				if (item && item.type === 'file') {
					seen++;
					if (seen > keepRecent) {
						out.value[v] = {
							type: 'text',
							text: '[earlier screenshot omitted to save context]',
						};
					}
				}
			}
		}
	}
}

function formatPreview(output: string): string {
	const firstLine = output.replace(/\r/g, '').trim();
	return firstLine.length > MAX_EVENT_PREVIEW
		? `${firstLine.slice(0, MAX_EVENT_PREVIEW)}… (${output.length} chars)`
		: firstLine;
}

function addUsage(a: LanguageModelUsage, b: LanguageModelUsage): LanguageModelUsage {
	return {
		...b,
		inputTokens: (a.inputTokens ?? 0) + (b.inputTokens ?? 0),
		outputTokens: (a.outputTokens ?? 0) + (b.outputTokens ?? 0),
		totalTokens: (a.totalTokens ?? 0) + (b.totalTokens ?? 0),
	};
}
