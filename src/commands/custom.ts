import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';

export interface CustomSlashCommand {
	name: string;
	command: string;
	description: string;
	template: string;
	scope: 'workspace' | 'global';
	filePath: string;
}

const GLOBAL_COMMANDS_DIR = join(homedir(), '.astra', 'commands');

function parseFrontmatter(raw: string): { description: string; body: string } {
	const normalized = raw.replace(/\r\n/g, '\n');
	if (normalized.startsWith('---\n')) {
		const endIdx = normalized.indexOf('\n---\n', 4);
		if (endIdx !== -1) {
			const header = normalized.slice(4, endIdx);
			const body = normalized.slice(endIdx + 5).trim();
			const descMatch = /^description:\s*(.+)$/im.exec(header);
			const description = descMatch
				? descMatch[1]!.trim().replace(/^["']|["']$/g, '')
				: '';
			return { description, body };
		}
	}
	return { description: '', body: normalized.trim() };
}

function scanCommandsDir(
	dir: string,
	scope: 'workspace' | 'global',
): CustomSlashCommand[] {
	if (!existsSync(dir)) return [];
	const out: CustomSlashCommand[] = [];
	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isFile()) continue;
			if (extname(entry.name).toLowerCase() !== '.md') continue;
			const rawName = basename(entry.name, extname(entry.name))
				.toLowerCase()
				.replace(/[^a-z0-9-_]+/g, '-');
			if (!rawName) continue;
			const filePath = join(dir, entry.name);
			const raw = readFileSync(filePath, 'utf-8');
			const { description, body } = parseFrontmatter(raw);
			if (!body) continue;
			const fallbackDesc =
				body
					.split('\n')
					.map((l) => l.replace(/^#+\s*/, '').trim())
					.find(Boolean)
					?.slice(0, 80) ?? 'Custom command';
			out.push({
				name: rawName,
				command: `/${rawName}`,
				description: description || fallbackDesc,
				template: body,
				scope,
				filePath,
			});
		}
	} catch {
		return [];
	}
	return out;
}

/**
 * Discovers custom `.md` slash commands from `<cwd>/.astra/commands/` and `~/.astra/commands/`.
 * Workspace commands override global commands with the same name.
 */
export function discoverCustomCommands(
	cwd: string,
	globalDir: string = GLOBAL_COMMANDS_DIR,
): CustomSlashCommand[] {
	const byName = new Map<string, CustomSlashCommand>();
	for (const cmd of scanCommandsDir(globalDir, 'global')) {
		byName.set(cmd.name, cmd);
	}
	for (const cmd of scanCommandsDir(join(cwd, '.astra', 'commands'), 'workspace')) {
		byName.set(cmd.name, cmd);
	}
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Expands a custom command template with `$ARGUMENTS` and positional `$1`, `$2`, ...
 */
export function expandCustomCommand(cmd: CustomSlashCommand, rawArgs: string): string {
	const args = rawArgs.trim();
	const parts = args ? args.split(/\s+/) : [];
	let expanded = cmd.template;
	let usedPlaceholder = false;

	if (expanded.includes('$ARGUMENTS')) {
		expanded = expanded.replace(/\$ARGUMENTS/g, args);
		usedPlaceholder = true;
	}
	expanded = expanded.replace(/\$(\d+)/g, (match, idxStr: string) => {
		const idx = Number.parseInt(idxStr, 10) - 1;
		if (idx >= 0 && idx < parts.length) {
			usedPlaceholder = true;
			return parts[idx]!;
		}
		return match;
	});

	if (!usedPlaceholder && args !== '') {
		expanded = `${expanded}\n\nAdditional context: ${args}`;
	}
	return expanded.trim();
}
