import { z } from 'zod';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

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
	const base = current ? [...current] : loadPromptHistory(file);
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
