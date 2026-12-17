import { generateText, tool, type ModelMessage, type ToolSet } from 'ai';
import { z } from 'zod';
import { readTool } from './read.js';
import { globTool } from './glob.js';
import { grepTool } from './grep.js';
import { webSearchTool } from './webSearch.js';
import { webFetchTool } from './webFetch.js';
import { truncateForModel } from '../context.js';
import { isPathInsideWorkspace, resolveToolPath } from './pathUtils.js';
import type { AstraTool, ToolContext } from './index.js';

const MAX_PARALLEL_TASKS = 5;
const MAX_WORKER_STEPS = 8;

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
	allowWeb: z
		.boolean()
		.optional()
		.describe('Allow workers to use web_search and web_fetch in addition to codebase read tools (default false).'),
});

export type DelegateTaskInput = z.infer<typeof delegateTaskInputSchema>;

async function runSingleWorker(
	task: DelegateTaskInput['tasks'][number],
	ctx: ToolContext,
	allowWeb: boolean,
	onWorkerStatus?: (status: string) => void,
): Promise<{ id: string; result: string; steps: number }> {
	if (!ctx.model) {
		return { id: task.id, result: 'Error: No active model available.', steps: 0 };
	}

	const allowedTools: Record<string, AstraTool<any>> = {
		[readTool.name]: readTool,
		[globTool.name]: globTool,
		[grepTool.name]: grepTool,
		...(allowWeb
			? {
					[webSearchTool.name]: webSearchTool,
					[webFetchTool.name]: webFetchTool,
				}
			: {}),
	};

	const modelTools: ToolSet = {};
	for (const t of Object.values(allowedTools)) {
		modelTools[t.name] = tool({
			description: t.description,
			inputSchema: t.inputSchema,
		});
	}

	const system =
		`You are an isolated parallel Astra worker ("${task.id}") operating in ${ctx.cwd}. ` +
		`Investigate thoroughly using your tools and return a concise, factual report with exact file paths, line numbers, or URLs. ` +
		`Do not invent output.`;

	const userMsg = task.scope ? `Focus scope: ${task.scope}\n\nTask: ${task.goal}` : task.goal;
	const messages: ModelMessage[] = [{ role: 'user', content: userMsg }];

	let lastText = '';
	let stepsUsed = 0;

	for (let step = 0; step < MAX_WORKER_STEPS; step++) {
		if (ctx.signal?.aborted) {
			onWorkerStatus?.('cancelled');
			return { id: task.id, result: '(Cancelled)', steps: stepsUsed };
		}
		stepsUsed++;
		onWorkerStatus?.(`step ${stepsUsed}`);
		const res = await generateText({
			model: ctx.model,
			system,
			messages,
			tools: modelTools,
			abortSignal: ctx.signal,
		});
		if (res.text) lastText = res.text;
		if (!res.toolCalls || res.toolCalls.length === 0) {
			onWorkerStatus?.('done');
			return { id: task.id, result: res.text || '(No report returned)', steps: stepsUsed };
		}
		const activeToolNames = [...new Set(res.toolCalls.map((c) => c.toolName))].join('+');
		onWorkerStatus?.(activeToolNames);

		const toolResults = await Promise.all(
			res.toolCalls.map(async (call) => {
				const def = allowedTools[call.toolName];
				let out: string;
				if (!def) {
					out = `Error: Tool "${call.toolName}" is not available to this worker.`;
				} else {
					const parsed = def.inputSchema.safeParse(call.input);
					if (!parsed.success) {
						out = `Error: Invalid arguments: ${parsed.error.message}`;
					} else {
						const rawPath =
							(parsed.data as Record<string, unknown>).filePath ??
							(parsed.data as Record<string, unknown>).path;
						if (
							typeof rawPath === 'string' &&
							!isPathInsideWorkspace(resolveToolPath(rawPath, ctx.cwd), ctx.cwd)
						) {
							out = `Error: Worker cannot read outside workspace (${ctx.cwd}).`;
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
					output: { type: 'text' as const, value: truncateForModel(out, 8_000) },
				};
			}),
		);

		messages.push(...res.response.messages);
		messages.push({ role: 'tool', content: toolResults });
	}

	return {
		id: task.id,
		result: lastText || `(Reached ${MAX_WORKER_STEPS}-step worker limit)`,
		steps: stepsUsed,
	};
}

export const delegateTaskTool: AstraTool<DelegateTaskInput> = {
	name: 'delegate_task',
	description:
		`Fan out 1 to ${MAX_PARALLEL_TASKS} independent read-only analysis or research subtasks to parallel isolated subagents. ` +
		'Each worker runs in its own context window and returns a concise report so the main conversation stays token-efficient. ' +
		'Great for reviewing multiple modules, auditing security + tests + types in parallel, or researching multiple angles concurrently.',
	inputSchema: delegateTaskInputSchema,
	readOnly: true,
	parallelSafe: false,
	requiresPermission: false,
	describeCall: ({ tasks }) =>
		`fan out ${tasks.length} parallel worker${tasks.length === 1 ? '' : 's'}: ${tasks.map((t) => t.id).join(', ')}`,

	async run(input: DelegateTaskInput, ctx: ToolContext): Promise<string> {
		if (!ctx.model) {
			return 'Error: No active model available for parallel delegation.';
		}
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
				runSingleWorker(t, ctx, input.allowWeb ?? false, (st) => {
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
