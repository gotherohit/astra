import { generateText, tool, type ModelMessage, type ToolResultPart, type ToolSet } from 'ai';
import { clearOldToolOutputs, truncateForModel } from './context.js';
import type { AstraTool, ToolContext } from './tools/index.js';
import { isPathInsideWorkspace, resolveToolPath } from './tools/pathUtils.js';

export interface SubagentOptions {
	system: string;
	prompt: string;
	tools: AstraTool<any>[];
	maxSteps: number;
	ctx: ToolContext;
	onStatus?: (status: string) => void;
}

const MAX_TOOL_OUTPUT_CHARS = 10_000;
/** Enough recent output to work with, small enough for every supported model. */
const KEEP_RECENT_OUTPUT_CHARS = 160_000;

/**
 * Runs a task in its own context window. Read-only tools are confined to the workspace;
 * anything else goes through the same permission prompts, checkpoints and hooks as the
 * main agent.
 */
export async function runSubagent(options: SubagentOptions): Promise<{ result: string; steps: number }> {
	const { ctx, maxSteps, onStatus } = options;
	if (!ctx.model) return { result: 'Error: No active model available.', steps: 0 };

	// Loaded here because the tool list itself contains the subagent tools.
	const { dispatchRich } = await import('./tools/index.js');
	const byName = new Map(options.tools.map((t) => [t.name, t]));
	const tools: ToolSet = {};
	for (const t of options.tools) {
		tools[t.name] = tool({ description: t.description, inputSchema: t.inputSchema });
	}
	let messages: ModelMessage[] = [{ role: 'user', content: options.prompt }];
	let lastText = '';

	const runCall = async (toolName: string, input: unknown): Promise<string> => {
		const def = byName.get(toolName);
		if (!def) return `Error: Tool "${toolName}" is not available to this worker.`;
		if (def.readOnly) {
			const args = (input ?? {}) as Record<string, unknown>;
			const path = args.filePath ?? args.path;
			if (typeof path === 'string' && !isPathInsideWorkspace(resolveToolPath(path, ctx.cwd), ctx.cwd)) {
				return `Error: Worker cannot read outside workspace (${ctx.cwd}).`;
			}
		}
		if (ctx.authorize) {
			const auth = await ctx.authorize(toolName, input);
			if (!auth.allowed) return `Error: ${auth.reason ?? 'Permission denied.'}`;
		} else if (!def.readOnly) {
			return 'Error: This worker may not change anything.';
		}
		return (await dispatchRich(toolName, input, ctx)).text;
	};

	for (let step = 1; step <= maxSteps; step++) {
		if (ctx.signal?.aborted) {
			onStatus?.('cancelled');
			return { result: '(Cancelled)', steps: step - 1 };
		}
		onStatus?.(`step ${step}`);
		const res = await generateText({
			model: ctx.model,
			system: options.system,
			messages,
			tools,
			abortSignal: ctx.signal,
			...(ctx.maxOutputTokens ? { maxOutputTokens: ctx.maxOutputTokens } : {}),
		});
		if (res.usage) ctx.onUsage?.(res.usage);
		if (res.text) lastText = res.text;
		const calls = res.toolCalls ?? [];
		if (calls.length === 0) {
			onStatus?.('done');
			return { result: res.text.trim() || '(No report returned)', steps: step };
		}
		onStatus?.([...new Set(calls.map((c) => c.toolName))].join('+'));

		const toResult = async (call: (typeof calls)[number]): Promise<ToolResultPart> => ({
			type: 'tool-result',
			toolCallId: call.toolCallId,
			toolName: call.toolName,
			output: {
				type: 'text',
				value: truncateForModel(await runCall(call.toolName, call.input), MAX_TOOL_OUTPUT_CHARS),
			},
		});
		const results: ToolResultPart[] = [];
		if (calls.every((c) => byName.get(c.toolName)?.readOnly !== false)) {
			results.push(...(await Promise.all(calls.map(toResult))));
		} else {
			// Changes run in the order the model asked for them.
			for (const call of calls) results.push(await toResult(call));
		}
		messages.push(...res.response.messages, { role: 'tool', content: results });
		messages = clearOldToolOutputs(messages, KEEP_RECENT_OUTPUT_CHARS);
	}

	onStatus?.('done');
	return {
		result: `${lastText}\n(Stopped at the ${maxSteps}-step worker limit; the task may be incomplete.)`.trim(),
		steps: maxSteps,
	};
}
