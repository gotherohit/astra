import { z } from 'zod';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ConversationTurn } from '../agent/types.js';

const MAX_PROMPTS = 200;
const DEFAULT_HISTORY_FILE = join(homedir(), '.astra', 'history.json');

const PromptHistorySchema = z.object({
	version: z.literal(1),
	prompts: z.array(z.string()),
});

export function loadPromptHistory(file: string = DEFAULT_HISTORY_FILE): string[] {
	try {
		const raw = readFileSync(file, 'utf-8');
		const parsed = PromptHistorySchema.safeParse(JSON.parse(raw));
		if (!parsed.success) return [];
		return parsed.data.prompts.slice(-MAX_PROMPTS);
	} catch {
		return [];
	}
}

export function appendPromptHistory(
	prompt: string,
	current?: string[],
	file: string = DEFAULT_HISTORY_FILE,
): string[] {
	const trimmed = prompt.trim();
	// Read the file each time: another Astra window may have added prompts to it meanwhile.
	const saved = loadPromptHistory(file);
	const base = saved.length > 0 ? saved : [...(current ?? [])];
	if (trimmed === '') return base;

	if (base[base.length - 1] !== trimmed) {
		base.push(trimmed);
	}

	const bounded = base.slice(-MAX_PROMPTS);
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			JSON.stringify({ version: 1, prompts: bounded }, null, 2),
			'utf-8',
		);
	} catch {
		// Never break interactive input if history cannot be persisted
	}
	return bounded;
}

/** These end a session, so they are always the last thing typed and never worth recalling. */
const NOT_RECALLED = new Set(['/exit', '/quit', '/clear', '/new']);

/** What the user typed in a saved session, oldest first. */
export function promptsOfSession(turns: ConversationTurn[]): string[] {
	return turns.filter((t) => !t.isSystemNotice).map((t) => t.userPrompt.trim());
}

/**
 * The order the up arrow walks through, newest last: prompts of the current session come
 * first, then everything typed in other sessions. Each prompt is offered once.
 */
export function orderForRecall(allPrompts: string[], sessionPrompts: string[]): string[] {
	const newestFirst = new Set([...allPrompts, ...sessionPrompts].reverse());
	return [...newestFirst]
		.filter((prompt) => prompt !== '' && !NOT_RECALLED.has(prompt.toLowerCase()))
		.reverse();
}
