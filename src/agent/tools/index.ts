import { readFile } from 'node:fs/promises';
import { tool, type LanguageModel, type LanguageModelUsage, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ToolMediaAttachment } from '../types.js';
import { readTool } from './read.js';
import { globTool } from './glob.js';
import { grepTool } from './grep.js';
import { writeTool } from './write.js';
import { editTool } from './edit.js';
import { bashTool } from './bash.js';
import { processTool } from './process.js';
import { webFetchTool } from './webFetch.js';
import { webSearchTool } from './webSearch.js';
import { loadSkillTool } from './loadSkill.js';
import { delegateResearchTool } from './delegateResearch.js';
import { delegateTaskTool } from './delegateTask.js';
import { memoryTool } from './memory.js';
import { browserTool } from './browser.js';
import { computerTool } from './computer.js';
import { formatHookResults, runPostFileHooks } from '../../hooks/index.js';
import { getEditDiagnostics } from '../../lsp/index.js';
import type { SandboxMode } from '../../config/config.js';
import { resolveToolPath } from './pathUtils.js';

export interface ToolContext {
	cwd: string;
	signal?: AbortSignal;
	model?: LanguageModel;
	onBeforeFileModify?: (absPath: string) => void;
	onProgress?: (detail: string) => void;
	/** Runs the normal permission check; subagents must use it before changing anything. */
	authorize?: (toolName: string, input: unknown) => Promise<{ allowed: boolean; reason?: string }>;
	/** Adds a subagent's token usage to the turn. */
	onUsage?: (usage: LanguageModelUsage) => void;
	planMode?: boolean;
	sandbox?: SandboxMode;
	maxOutputTokens?: number;
}

export interface RichToolOutput {
	text: string;
	images?: ToolMediaAttachment[];
}

export type ToolRunResult = string | RichToolOutput;

export interface AstraTool<TInput = unknown> {
	name: string;
	description: string;
	inputSchema: z.ZodType<TInput>;
	run: (input: TInput, ctx: ToolContext) => Promise<ToolRunResult>;
	readOnly?: boolean;
	parallelSafe?: boolean;
	requiresPermission?: boolean;
	describeCall?: (input: TInput) => string;
}

export function normalizeToolOutput(result: ToolRunResult): RichToolOutput {
	if (typeof result === 'string') {
		return { text: result };
	}
	return result;
}

export const toolRegistry: Record<string, AstraTool<any>> = {
	[readTool.name]: readTool,
	[globTool.name]: globTool,
	[grepTool.name]: grepTool,
	[writeTool.name]: writeTool,
	[editTool.name]: editTool,
	[bashTool.name]: bashTool,
	[processTool.name]: processTool,
	[webFetchTool.name]: webFetchTool,
	[webSearchTool.name]: webSearchTool,
	[loadSkillTool.name]: loadSkillTool,
	[delegateResearchTool.name]: delegateResearchTool,
	[delegateTaskTool.name]: delegateTaskTool,
	[memoryTool.name]: memoryTool,
	[browserTool.name]: browserTool,
	[computerTool.name]: computerTool,
};

export function getTool(name: string): AstraTool<any> | undefined {
	return toolRegistry[name];
}

export function describeToolCall(name: string, input: unknown): string {
	const t = toolRegistry[name];
	if (t?.describeCall) {
		const parsed = t.inputSchema.safeParse(input);
		if (parsed.success) {
			return t.describeCall(parsed.data);
		}
	}
	try {
		return JSON.stringify(input);
	} catch {
		return String(input);
	}
}

export function buildModelTools(extraTools?: ToolSet): ToolSet {
	const modelTools: ToolSet = {};

	for (const t of Object.values(toolRegistry)) {
		modelTools[t.name] = tool({
			description: t.description,
			inputSchema: t.inputSchema,
		});
	}
	if (extraTools) {
		for (const [name, def] of Object.entries(extraTools)) {
			// Never let external MCP tools shadow built-in core tools
			if (!(name in modelTools)) {
				modelTools[name] = def;
			}
		}
	}
	return modelTools;
}

/** Parallel workers may edit the same file; run changes to one path one after another. */
const fileQueues = new Map<string, Promise<unknown>>();

async function withFileLock<T>(path: string, run: () => Promise<T>): Promise<T> {
	const key = process.platform === 'win32' ? path.toLowerCase() : path;
	const previous = fileQueues.get(key) ?? Promise.resolve();
	const current = previous.then(run, run);
	fileQueues.set(key, current);
	try {
		return await current;
	} finally {
		if (fileQueues.get(key) === current) fileQueues.delete(key);
	}
}

export async function dispatchRich(
	name: string,
	rawInput: unknown,
	ctx: ToolContext = { cwd: process.cwd() },
): Promise<RichToolOutput> {
	const t = toolRegistry[name];
	if (t === undefined) {
		return { text: `Error: unknown tool "${name}".` };
	}

	const parsed = t.inputSchema.safeParse(rawInput);
	if (!parsed.success) {
		return { text: `Error: invalid arguments for "${name}": ${parsed.error.message}` };
	}

	try {
		if (name !== 'edit' && name !== 'write') {
			return normalizeToolOutput(await t.run(parsed.data, ctx));
		}
		const { filePath } = parsed.data as { filePath: string };
		const absPath = resolveToolPath(filePath, ctx.cwd);
		return await withFileLock(absPath, async () => {
			const res = normalizeToolOutput(await t.run(parsed.data, ctx));
			if (/^Error\b/.test(res.text)) return res;
			const hookResults = await runPostFileHooks(
				name === 'edit' ? 'postEdit' : 'postWrite',
				filePath,
				ctx.cwd,
				{ signal: ctx.signal },
			);
			// Read back: a formatter hook may have changed the file.
			const diagnostics = await readFile(absPath, 'utf-8')
				.then((content) => getEditDiagnostics(absPath, content, ctx.cwd))
				.catch(() => '');
			return { ...res, text: `${res.text}${formatHookResults(hookResults)}${diagnostics}` };
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { text: `Error: "${name}" failed: ${message}` };
	}
}

export async function dispatch(
	name: string,
	rawInput: unknown,
	ctx: ToolContext = { cwd: process.cwd() },
): Promise<string> {
	const res = await dispatchRich(name, rawInput, ctx);
	return res.text;
}
