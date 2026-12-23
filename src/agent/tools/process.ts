import { z } from 'zod';
import { backgroundProcesses } from '../processes.js';
import type { AstraTool, ToolContext } from './index.js';

const processInputSchema = z.object({
	action: z.enum(['list', 'output', 'stop']),
	id: z.string().optional().describe('Background command ID such as "bg1" (for output and stop).'),
	waitMs: z
		.number()
		.int()
		.min(0)
		.max(300_000)
		.optional()
		.describe('For output: wait up to this long for the command to finish before reading.'),
});

type ProcessInput = z.infer<typeof processInputSchema>;

/** Only touches commands Astra itself started, so it needs no separate approval. */
export const processTool: AstraTool<ProcessInput> = {
	name: 'process',
	description:
		'Manage commands started with bash background: true. "list" shows them, "output" returns new output since the last read, "stop" ends one.',
	inputSchema: processInputSchema,
	readOnly: true,
	parallelSafe: false,
	requiresPermission: false,
	describeCall: ({ action, id }) => (id ? `${action} ${id}` : action),

	run: async ({ action, id, waitMs }: ProcessInput, ctx: ToolContext): Promise<string> => {
		if (action === 'list') {
			const all = backgroundProcesses.list();
			if (all.length === 0) return 'No background commands.';
			return all.map((p) => `${p.id} [${p.status}, ${p.seconds}s] ${p.command}`).join('\n');
		}
		if (!id) return `Error: "${action}" needs an id. Use action "list" to see them.`;
		if (action === 'stop') {
			return (await backgroundProcesses.stop(id)) ? `Stopped ${id}.` : `Error: No background command "${id}".`;
		}
		const res = await backgroundProcesses.read(id, waitMs ?? 0, ctx.signal);
		if (!res) return `Error: No background command "${id}".`;
		return `Status: ${res.status}\n\n${res.output.trim() || '(no new output)'}`;
	},
};
