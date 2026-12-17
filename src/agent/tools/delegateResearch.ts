import { z } from 'zod';
import {
	generateText,
	tool,
	type ModelMessage,
	type ToolResultPart,
	type ToolSet,
} from 'ai';
import { readTool } from './read.js';
import { globTool } from './glob.js';
import { grepTool } from './grep.js';
import { loadSkillTool } from './loadSkill.js';
import { truncateForModel } from '../context.js';
import { isPathInsideWorkspace, resolveToolPath } from './pathUtils.js';
import type { AstraTool, ToolContext } from './index.js';

const SUBAGENT_MAX_STEPS = 10;

const READ_ONLY_SUBTOOLS: Record<string, AstraTool<any>> = {
	[readTool.name]: readTool,
	[globTool.name]: globTool,
	[grepTool.name]: grepTool,
	[loadSkillTool.name]: loadSkillTool,
};

const delegateInputSchema = z.object({
	task: z
		.string()
		.min(1)
		.describe(
			'Focused read-only research question or codebase investigation to delegate to an isolated subagent.',
		),
});

type DelegateInput = z.infer<typeof delegateInputSchema>;

function buildSubagentTools(): ToolSet {
	const set: ToolSet = {};
	for (const t of Object.values(READ_ONLY_SUBTOOLS)) {
		set[t.name] = tool({
			description: t.description,
			inputSchema: t.inputSchema,
		});
	}
	return set;
}

/**
 * Isolated read-only research subagent tool.
 * Runs up to 10 steps in its own fresh context window so heavy file exploration
 * returns a compact answer without bloating the main conversation's token budget.
 */
export const delegateResearchTool: AstraTool<DelegateInput> = {
	name: 'delegate_research',
	description:
		'Delegate a read-only codebase research task (exploring multiple files, tracing symbols, summarizing modules) ' +
		'to an isolated subagent so large file reads do not bloat the main context window. ' +
		'Cannot modify files or run shell commands.',
	inputSchema: delegateInputSchema,
	readOnly: true,
	parallelSafe: true,
	requiresPermission: false,
	describeCall: ({ task }) => (task.length > 64 ? `${task.slice(0, 63)}…` : task),

	run: async ({ task }: DelegateInput, ctx: ToolContext): Promise<string> => {
		if (!ctx.model) {
			return 'Error: delegate_research requires an active model context.';
		}

		const messages: ModelMessage[] = [{ role: 'user', content: task }];
		const tools = buildSubagentTools();
		const system =
			`You are a focused read-only research subagent working inside ${ctx.cwd}. ` +
			`Use glob, grep, and read to answer the task accurately and concisely. ` +
			`Cite exact file paths and line numbers. Never invent paths or behavior.`;

		let lastText = '';

		for (let step = 0; step < SUBAGENT_MAX_STEPS; step++) {
			if (ctx.signal?.aborted) {
				return 'Error: Research subagent cancelled.';
			}

			const res = await generateText({
				model: ctx.model,
				system,
				messages,
				tools,
				abortSignal: ctx.signal,
			});

			if (res.text) lastText = res.text;
			const calls = res.toolCalls ?? [];
			if (calls.length === 0) {
				return res.text.trim() || '(Subagent returned no output.)';
			}

			const toolResults: ToolResultPart[] = await Promise.all(
				calls.map(async (call) => {
					const def = READ_ONLY_SUBTOOLS[call.toolName];
					let out: string;
					if (!def) {
						out = `Error: Tool "${call.toolName}" is not available in read-only subagent.`;
					} else {
						const parsed = def.inputSchema.safeParse(call.input);
						if (!parsed.success) {
							out = `Error: Invalid arguments: ${parsed.error.message}`;
						} else {
							// Enforce workspace boundary inside subagent
							const rawPath =
								(parsed.data as Record<string, unknown>).filePath ??
								(parsed.data as Record<string, unknown>).path;
							if (
								typeof rawPath === 'string' &&
								!isPathInsideWorkspace(resolveToolPath(rawPath, ctx.cwd), ctx.cwd)
							) {
								out = `Error: Subagent cannot read outside workspace (${ctx.cwd}).`;
							} else {
								const runRes = await def.run(parsed.data, { cwd: ctx.cwd, signal: ctx.signal });
								out = typeof runRes === 'string' ? runRes : runRes.text;
							}
						}
					}
					return {
						type: 'tool-result' as const,
						toolCallId: call.toolCallId,
						toolName: call.toolName,
						output: { type: 'text' as const, value: truncateForModel(out, 10_000) },
					};
				}),
			);

			messages.push(...res.response.messages);
			messages.push({ role: 'tool', content: toolResults });
		}

		return lastText.trim() || `(Research subagent reached ${SUBAGENT_MAX_STEPS}-step limit.)`;
	},
};
