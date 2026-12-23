import { z } from 'zod';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { resolveToolPath } from './pathUtils.js';
import type { AstraTool, ToolContext } from './index.js';

const writeInputSchema = z.object({
	filePath: z
		.string()
		.min(1)
		.describe('Path to the file to create or overwrite (absolute or workspace-relative).'),
	content: z.string().describe('Full text content to write to the file.'),
});

type WriteInput = z.infer<typeof writeInputSchema>;

export const writeTool: AstraTool<WriteInput> = {
	name: 'write',
	description:
		'Create a new file or overwrite an existing file with the provided content. ' +
		'Creates missing parent directories automatically. Prefer `edit` for small changes to existing files.',
	inputSchema: writeInputSchema,
	readOnly: false,
	parallelSafe: false,
	requiresPermission: true,
	describeCall: ({ filePath, content }) => `${filePath} (${content.length} chars)`,

	run: async ({ filePath, content }: WriteInput, ctx: ToolContext): Promise<string> => {
		const resolvedPath = resolveToolPath(filePath, ctx.cwd);
		try {
			ctx.onBeforeFileModify?.(resolvedPath);
			await mkdir(dirname(resolvedPath), { recursive: true });
			await writeFile(resolvedPath, content, { encoding: 'utf-8', signal: ctx.signal });
			const lineCount = content === '' ? 0 : content.split('\n').length;
			return `Wrote ${Buffer.byteLength(content, 'utf-8')} bytes (${lineCount} lines) to ${resolvedPath}.`;
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			if (e.name === 'AbortError') return 'Error: Write cancelled.';
			return `Error: Could not write "${resolvedPath}": ${e.message}`;
		}
	},
};
