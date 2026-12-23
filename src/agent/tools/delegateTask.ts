import { z } from 'zod';
import { readTool } from './read.js';
import { globTool } from './glob.js';
import { grepTool } from './grep.js';
import { webSearchTool } from './webSearch.js';
import { webFetchTool } from './webFetch.js';
import { editTool } from './edit.js';
import { writeTool } from './write.js';
import { bashTool } from './bash.js';
import { getShell } from '../shell.js';
import { runSubagent } from '../subagent.js';
import type { AstraTool, ToolContext } from './index.js';

const MAX_PARALLEL_TASKS = 5;
const MAX_RESEARCH_STEPS = 30;
const MAX_EDIT_STEPS = 60;

const delegateTaskInputSchema = z.object({
	tasks: z
		.array(
			z.object({
				id: z.string().min(1).describe('Short label for this subtask (e.g. "auth-audit", "test-gaps").'),
				goal: z.string().min(1).describe('Self-contained objective for this parallel worker.'),
				scope: z
					.string()
					.optional()
					.describe('Optional subdirectory, file, or domain focus.'),
			}),
		)
		.min(1)
		.max(MAX_PARALLEL_TASKS)
		.describe(`1 to ${MAX_PARALLEL_TASKS} independent subtasks to execute concurrently.`),
	mode: z
		.enum(['research', 'edit'])
		.optional()
		.describe('"research" (default) is read-only. "edit" lets workers change files and run commands; the user still approves those actions. Give edit workers separate files.'),
	allowWeb: z
		.boolean()
		.optional()
		.describe('Allow workers to use web_search and web_fetch in addition to codebase read tools (default false).'),
});

export type DelegateTaskInput = z.infer<typeof delegateTaskInputSchema>;

async function runSingleWorker(
	task: DelegateTaskInput['tasks'][number],
	ctx: ToolContext,
	options: { allowWeb: boolean; canEdit: boolean },
	onStatus: (status: string) => void,
): Promise<{ id: string; result: string; steps: number }> {
	const tools: AstraTool<any>[] = [readTool, globTool, grepTool];
	if (options.allowWeb) tools.push(webSearchTool, webFetchTool);
	if (options.canEdit) tools.push(editTool, writeTool, bashTool);

	const system =
		`You are an isolated parallel Astra worker ("${task.id}") operating in ${ctx.cwd}. ` +
		(options.canEdit
			? `Complete the task yourself: make the edits, then check them with the project's own tests or build where that is quick. ` +
				`Other workers may be changing other files at the same time, so stay within your task. ` +
				`Shell used by bash: ${getShell().label}. Finish with a short report listing every file you changed and what you verified.`
			: `Investigate thoroughly using your tools and return a concise, factual report with exact file paths, line numbers, or URLs.`) +
		` Do not invent output.`;
	const res = await runSubagent({
		system,
		prompt: task.scope ? `Focus scope: ${task.scope}\n\nTask: ${task.goal}` : task.goal,
		tools,
		maxSteps: options.canEdit ? MAX_EDIT_STEPS : MAX_RESEARCH_STEPS,
		ctx,
		onStatus,
	});
	return { id: task.id, ...res };
}

export const delegateTaskTool: AstraTool<DelegateTaskInput> = {
	name: 'delegate_task',
	description:
		`Fan out 1 to ${MAX_PARALLEL_TASKS} independent subtasks to parallel isolated subagents, either read-only research or real edits (mode "edit"). ` +
		'Each worker runs in its own context window and returns a concise report so the main conversation stays token-efficient. ' +
		'Great for reviewing multiple modules, auditing security + tests + types in parallel, or researching multiple angles concurrently.',
	inputSchema: delegateTaskInputSchema,
	readOnly: true,
	parallelSafe: false,
	requiresPermission: false,
	describeCall: ({ tasks, mode }) =>
		`fan out ${tasks.length} parallel ${mode === 'edit' ? 'editing ' : ''}worker${tasks.length === 1 ? '' : 's'}: ${tasks.map((t) => t.id).join(', ')}`,

	async run(input: DelegateTaskInput, ctx: ToolContext): Promise<string> {
		if (!ctx.model) {
			return 'Error: No active model available for parallel delegation.';
		}
		const canEdit = input.mode === 'edit' && ctx.planMode !== true;
		const statuses = new Map<string, string>(input.tasks.map((t) => [t.id, 'starting']));
		const emitProgress = () => {
			if (!ctx.onProgress) return;
			const total = input.tasks.length;
			let doneCount = 0;
			const active: string[] = [];
			for (const [id, st] of statuses.entries()) {
				if (st === 'done' || st === 'error' || st === 'cancelled') {
					doneCount++;
				} else {
					active.push(`${id} (${st})`);
				}
			}
			const summary =
				active.length > 0
					? `Subagents (${doneCount}/${total} done) · ${active.join(', ')}`
					: `Subagents (${doneCount}/${total} done)`;
			ctx.onProgress(summary);
		};
		emitProgress();

		const reports = await Promise.all(
			input.tasks.map((t) =>
				runSingleWorker(t, ctx, { allowWeb: input.allowWeb ?? false, canEdit }, (st) => {
					statuses.set(t.id, st);
					emitProgress();
				}).catch((err) => {
					statuses.set(t.id, 'error');
					emitProgress();
					return {
						id: t.id,
						result: `Error: ${err instanceof Error ? err.message : String(err)}`,
						steps: 0,
					};
				}),
			),
		);

		const sections = reports.map(
			(r) => `### Worker: ${r.id} (${r.steps} step${r.steps === 1 ? '' : 's'})\n${r.result}`,
		);
		return `Parallel delegation complete (${reports.length} worker${reports.length === 1 ? '' : 's'}):\n\n${sections.join('\n\n---\n\n')}`;
	},
};
