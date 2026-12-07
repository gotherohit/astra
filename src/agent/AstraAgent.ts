import {
	streamText,
	type LanguageModel,
	type ModelMessage,
	type ToolResultPart,
	type LanguageModelUsage,
} from 'ai';
import type { AgentInput, AgentOutput, AgentEvent, Segment } from './types.js';
import { buildSystemPrompt } from './systemPrompt.js';
import {
	buildModelTools,
	describeToolCall,
	dispatch,
	getTool,
	type ToolContext,
} from './tools/index.js';
import { PermissionManager, type PermissionPromptHandler } from './permissions.js';
import { buildBoundedMessages, truncateForModel } from './context.js';

export interface RunOptions {
	model: LanguageModel;
	onToken: (delta: string) => void;
	onEvent?: (event: AgentEvent) => void;
	onPermissionRequest?: PermissionPromptHandler;
	cwd?: string;
	signal?: AbortSignal;
	system?: string;
	maxSteps?: number;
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

	constructor(permissions: PermissionManager = new PermissionManager()) {
		this.permissions = permissions;
	}

	private async step(
		messages: ModelMessage[],
		options: RunOptions,
		systemPrompt: string,
		onStepToken: (delta: string) => void,
	): Promise<StepResult> {
		let streamError: unknown;

		const result = streamText({
			model: options.model,
			system: systemPrompt,
			messages,
			tools: buildModelTools(),
			abortSignal: options.signal,
			// Suppress AI SDK's default console.error dump and capture the real error cleanly
			onError: ({ error }) => {
				streamError = error;
			},
		});

		let text = '';
		for await (const delta of result.textStream) {
			text += delta;
			onStepToken(delta);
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
		const systemPrompt = options.system ?? buildSystemPrompt({ cwd });

		const messages = buildBoundedMessages(input.conversationHistory, input.prompt, {
			compactedSummary: input.compactedSummary,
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

				const step = await this.step(messages, options, systemPrompt, pushToken);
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

				const toolCtx: ToolContext = { cwd, signal: options.signal };
				const toolResults = await this.executeToolCalls(
					step.toolCalls,
					toolCtx,
					options.onPermissionRequest,
					pushEvent,
				);

				messages.push(...step.responseMessages);
				messages.push({ role: 'tool', content: toolResults });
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
					emit({
						type: 'tool-call',
						toolName: call.toolName,
						input: call.input,
						summary: describeToolCall(call.toolName, call.input),
					});
				}

				const outputs = await Promise.all(
					batch.map((call) => dispatch(call.toolName, call.input, ctx)),
				);

				for (let j = 0; j < batch.length; j++) {
					const call = batch[j]!;
					const rawOutput = outputs[j] ?? '';
					const modelOutput = truncateForModel(rawOutput);
					emit({
						type: 'tool-result',
						toolName: call.toolName,
						output: formatPreview(rawOutput),
						isError: rawOutput.startsWith('Error:'),
					});
					results.push({
						type: 'tool-result',
						toolCallId: call.toolCallId,
						toolName: call.toolName,
						output: { type: 'text', value: modelOutput },
					});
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

			let rawOutput: string;
			if (def !== undefined) {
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
					rawOutput = `Error: ${auth.reason ?? 'Permission denied.'}`;
				} else {
					rawOutput = await dispatch(call.toolName, call.input, ctx);
				}
			} else {
				rawOutput = await dispatch(call.toolName, call.input, ctx);
			}

			const modelOutput = truncateForModel(rawOutput);
			emit({
				type: 'tool-result',
				toolName: call.toolName,
				output: formatPreview(rawOutput),
				isError: rawOutput.startsWith('Error:'),
			});
			results.push({
				type: 'tool-result',
				toolCallId: call.toolCallId,
				toolName: call.toolName,
				output: { type: 'text', value: modelOutput },
			});
		}

		return results;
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
