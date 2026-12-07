import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { resolveToolPath } from './pathUtils.js';
import type { AstraTool, ToolContext } from './index.js';

const DEFAULT_LINE_LIMIT = 2000;
const MAX_LINE_LENGTH = 2000;

const readInputSchema = z.object({
	filePath: z
		.string()
		.min(1)
		.describe('Path to the file to read (absolute or relative to the workspace).'),
	offset: z
		.number()
		.int()
		.positive()
		.optional()
		.describe('1-based line number to start reading from. Defaults to 1.'),
	limit: z
		.number()
		.int()
		.positive()
		.optional()
		.describe('Maximum number of lines to read. Defaults to 2000.'),
});

type ReadInput = z.infer<typeof readInputSchema>;

export const readTool: AstraTool<ReadInput> = {
	name: 'read',
	description:
		'Read a file from the local filesystem with line numbers (cat -n style). ' +
		'Accepts absolute or workspace-relative paths. Use `offset` and `limit` to page through large files.',
	inputSchema: readInputSchema,
	readOnly: true,
	parallelSafe: true,
	requiresPermission: false,
	describeCall: ({ filePath, offset, limit }) => {
		const range =
			offset !== undefined || limit !== undefined
				? ` (offset=${offset ?? 1}, limit=${limit ?? DEFAULT_LINE_LIMIT})`
				: '';
		return `${filePath}${range}`;
	},

	run: async ({ filePath, offset, limit }: ReadInput, ctx: ToolContext): Promise<string> => {
		const resolvedPath = resolveToolPath(filePath, ctx.cwd);

		let content: string;
		try {
			content = await readFile(resolvedPath, { encoding: 'utf-8', signal: ctx.signal });
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			if (e.name === 'AbortError') return 'Error: Read cancelled.';
			if (e.code === 'ENOENT') return `Error: File not found: ${resolvedPath}`;
			if (e.code === 'EISDIR') return `Error: Path is a directory, not a file: ${resolvedPath}`;
			if (e.code === 'EACCES') return `Error: Permission denied: ${resolvedPath}`;
			return `Error reading file: ${e.message}`;
		}

		if (content === '') {
			return `(File is empty: ${resolvedPath})`;
		}

		const allLines = content.split('\n');
		const startIndex = (offset ?? 1) - 1;
		const count = limit ?? DEFAULT_LINE_LIMIT;

		const selected = allLines.slice(startIndex, startIndex + count);

		if (selected.length === 0) {
			return `(No lines to read: file has ${allLines.length} lines, offset was ${offset ?? 1}.)`;
		}

		const numbered = selected.map((line, i) => {
			const lineNumber = startIndex + i + 1;
			const cleanLine = line.endsWith('\r') ? line.slice(0, -1) : line;
			const clipped =
				cleanLine.length > MAX_LINE_LENGTH
					? cleanLine.slice(0, MAX_LINE_LENGTH) + '… [line truncated]'
					: cleanLine;
			return `${lineNumber}\t${clipped}`;
		});

		const lastLineShown = startIndex + selected.length;
		const footer =
			lastLineShown < allLines.length
				? `\n\n… ${allLines.length - lastLineShown} more lines. ` +
					`Call read again with offset=${lastLineShown + 1} to continue.`
				: '';
		return numbered.join('\n') + footer;
	},
};
