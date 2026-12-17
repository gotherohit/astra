import { tool, type LanguageModel, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ToolMediaAttachment } from '../types.js';
import { readTool } from './read.js';
import { globTool } from './glob.js';
import { grepTool } from './grep.js';
import { writeTool } from './write.js';
import { editTool } from './edit.js';
import { bashTool } from './bash.js';
import { webFetchTool } from './webFetch.js';
import { webSearchTool } from './webSearch.js';
import { loadSkillTool } from './loadSkill.js';
import { delegateResearchTool } from './delegateResearch.js';
import { browserTool } from './browser.js';
import { computerTool } from './computer.js';

export interface ToolContext {
	cwd: string;
	signal?: AbortSignal;
	model?: LanguageModel;
	onBeforeFileModify?: (absPath: string) => void;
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
	[webFetchTool.name]: webFetchTool,
	[webSearchTool.name]: webSearchTool,
	[loadSkillTool.name]: loadSkillTool,
	[delegateResearchTool.name]: delegateResearchTool,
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
		return normalizeToolOutput(await t.run(parsed.data, ctx));
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { text: `Error while running "${name}": ${message}` };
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
