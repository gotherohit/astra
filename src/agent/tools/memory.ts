import { z } from 'zod';
import {
	deleteProjectMemory,
	loadProjectMemory,
	upsertProjectMemory,
} from '../../memory/index.js';
import type { AstraTool, ToolContext } from './index.js';

const memoryInputSchema = z.object({
	action: z
		.enum(['save', 'list', 'delete'])
		.describe('Whether to save/update a memory, list existing memories, or delete one.'),
	key: z
		.string()
		.optional()
		.describe('Short kebab-case key (e.g. "test-command", "preferred-pkg-manager"). Required for save/delete.'),
	content: z
		.string()
		.optional()
		.describe('Concise fact, convention, or preference to remember across sessions (required for save).'),
});

type MemoryToolInput = z.infer<typeof memoryInputSchema>;

export const memoryTool: AstraTool<MemoryToolInput> = {
	name: 'project_memory',
	description:
		'Persist, list, or delete cross-session project memories stored under ~/.astra/memory/ ' +
		'(never touches git). Use when the user asks you to remember a preference, convention, command, or pitfall for this workspace.',
	inputSchema: memoryInputSchema,
	readOnly: false,
	parallelSafe: false,
	requiresPermission: false,
	describeCall(input) {
		if (input.action === 'list') return 'list memories';
		return `${input.action} "${input.key ?? ''}"`;
	},

	async run(input: MemoryToolInput, ctx: ToolContext): Promise<string> {
		if (input.action === 'list') {
			const entries = loadProjectMemory(ctx.cwd);
			if (entries.length === 0) return 'No project memories saved for this workspace yet.';
			return entries.map((e) => `- ${e.key}: ${e.content}`).join('\n');
		}
		if (input.action === 'delete') {
			if (!input.key) return 'Error: "key" is required for delete.';
			const removed = deleteProjectMemory(ctx.cwd, input.key);
			return removed
				? `Deleted project memory "${input.key}".`
				: `Memory "${input.key}" not found.`;
		}
		if (!input.key || !input.content) {
			return 'Error: Both "key" and "content" are required for save.';
		}
		const saved = upsertProjectMemory(ctx.cwd, input.key, input.content);
		return `Saved project memory "${saved.key}": ${saved.content}`;
	},
};
