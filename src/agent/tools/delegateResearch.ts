import { z } from 'zod';
import { readTool } from './read.js';
import { globTool } from './glob.js';
import { grepTool } from './grep.js';
import { loadSkillTool } from './loadSkill.js';
import { runSubagent } from '../subagent.js';
import type { AstraTool, ToolContext } from './index.js';

const MAX_STEPS = 30;

const delegateInputSchema = z.object({
	task: z
		.string()
		.min(1)
		.describe(
			'Focused read-only research question or codebase investigation to delegate to an isolated subagent.',
		),
});

type DelegateInput = z.infer<typeof delegateInputSchema>;

/**
 * Isolated read-only research subagent tool.
 * Runs in its own fresh context window so heavy file exploration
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

		const { result } = await runSubagent({
			system:
				`You are a focused read-only research subagent working inside ${ctx.cwd}. ` +
				`Use glob, grep, and read to answer the task accurately and concisely. ` +
				`Cite exact file paths and line numbers. Never invent paths or behavior.`,
			prompt: task,
			tools: [readTool, globTool, grepTool, loadSkillTool],
			maxSteps: MAX_STEPS,
			ctx,
		});
		return result;
	},
};
