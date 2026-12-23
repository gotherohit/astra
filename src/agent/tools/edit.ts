import { z } from 'zod';
import { readFile, writeFile } from 'node:fs/promises';
import { resolveToolPath } from './pathUtils.js';
import type { AstraTool, ToolContext } from './index.js';

const editInputSchema = z.object({
	filePath: z
		.string()
		.min(1)
		.describe('Path to the existing file to edit (absolute or workspace-relative).'),
	oldString: z
		.string()
		.min(1)
		.describe('Exact text snippet to find and replace. Must be unique unless replaceAll is true.'),
	newString: z.string().describe('Replacement text (empty string deletes oldString).'),
	replaceAll: z
		.boolean()
		.optional()
		.describe('Replace every occurrence of oldString when true. Defaults to false.'),
});

type EditInput = z.infer<typeof editInputSchema>;

export const editTool: AstraTool<EditInput> = {
	name: 'edit',
	description:
		'Make a targeted search-and-replace edit in an existing file. ' +
		'By default requires `oldString` to match exactly once to prevent unintended edits. ' +
		'Set `replaceAll: true` to replace every occurrence.',
	inputSchema: editInputSchema,
	readOnly: false,
	parallelSafe: false,
	requiresPermission: true,
	describeCall: ({ filePath, replaceAll }) =>
		replaceAll ? `${filePath} (replaceAll)` : filePath,

	run: async (
		{ filePath, oldString, newString, replaceAll }: EditInput,
		ctx: ToolContext,
	): Promise<string> => {
		if (oldString === newString) {
			return 'Error: oldString and newString are identical; no change made.';
		}

		const resolvedPath = resolveToolPath(filePath, ctx.cwd);
		let content: string;
		try {
			content = await readFile(resolvedPath, { encoding: 'utf-8', signal: ctx.signal });
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			if (e.code === 'ENOENT') return `Error: File not found: ${resolvedPath}`;
			return `Error: Could not read "${resolvedPath}": ${e.message}`;
		}

		// Normalize CRLF match if file uses CRLF while oldString uses LF
		const usesCrlf = content.includes('\r\n') && !oldString.includes('\r\n');
		const needle = usesCrlf ? oldString.replace(/\n/g, '\r\n') : oldString;
		const replacement = usesCrlf ? newString.replace(/\n/g, '\r\n') : newString;

		const parts = content.split(needle);
		const occurrences = parts.length - 1;

		if (occurrences === 0) {
			return `Error: Could not find oldString in ${resolvedPath}. Read the file to verify exact whitespace and content.`;
		}

		if (occurrences > 1 && !replaceAll) {
			return (
				`Error: oldString matched ${occurrences} times in ${resolvedPath}. ` +
				`Provide more surrounding context to make it unique, or set replaceAll: true.`
			);
		}

		const updated = parts.join(replacement);
		try {
			ctx.onBeforeFileModify?.(resolvedPath);
			await writeFile(resolvedPath, updated, { encoding: 'utf-8', signal: ctx.signal });
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			return `Error: Could not write "${resolvedPath}": ${e.message}`;
		}

		const oldLines = oldString.split('\n').length;
		const newLines = newString === '' ? 0 : newString.split('\n').length;
		return (
			`Edited ${resolvedPath}: replaced ${occurrences} occurrence${occurrences === 1 ? '' : 's'} ` +
			`(-${oldLines} / +${newLines} lines per match).`
		);
	},
};
