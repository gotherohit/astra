import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface SkillInfo {
	name: string;
	description: string;
	body: string;
	filePath: string;
	scope: 'global' | 'project' | 'shared';
}

export const GLOBAL_SKILLS_DIR = join(homedir(), '.astra', 'skills');

const MAX_SKILL_BODY_CHARS = 12_000;

/**
 * Parses YAML-style `--- ... ---` frontmatter from a SKILL.md file without external dependencies.
 */
export function parseSkillMarkdown(
	raw: string,
	fallbackName: string,
): { name: string; description: string; body: string } {
	const normalized = raw.replace(/\r\n/g, '\n');
	let name = fallbackName;
	let description = '';
	let body = normalized.trim();

	const fmMatch = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
	if (fmMatch) {
		const frontmatter = fmMatch[1] ?? '';
		body = (fmMatch[2] ?? '').trim();

		const fmLines = frontmatter.split('\n');
		for (let i = 0; i < fmLines.length; i++) {
			const line = fmLines[i] ?? '';
			if (/^\s/.test(line)) continue;
			const colonIdx = line.indexOf(':');
			if (colonIdx === -1) continue;
			const key = line.slice(0, colonIdx).trim().toLowerCase();
			let val = line.slice(colonIdx + 1).trim();
			// Support YAML block scalars (> / >- / | / |-) for multiline descriptions
			if (/^[>|][+-]?$/.test(val)) {
				const parts: string[] = [];
				while (i + 1 < fmLines.length && (/^\s+/.test(fmLines[i + 1] ?? '') || (fmLines[i + 1] ?? '').trim() === '')) {
					i++;
					const trimmed = (fmLines[i] ?? '').trim();
					if (trimmed !== '') parts.push(trimmed);
				}
				val = parts.join(' ').trim();
			}
			// Strip optional surrounding quotes
			if (
				(val.startsWith('"') && val.endsWith('"')) ||
				(val.startsWith("'") && val.endsWith("'"))
			) {
				val = val.slice(1, -1).trim();
			}
			if (key === 'name' && val !== '') name = val;
			if (key === 'description' && val !== '') description = val;
		}
	}

	if (description === '') {
		const firstLine = body
			.split('\n')
			.map((l) => l.replace(/^#+\s*/, '').trim())
			.find((l) => l !== '');
		description = firstLine ? firstLine.slice(0, 120) : `Run the ${name} skill`;
	}

	const clippedBody =
		body.length > MAX_SKILL_BODY_CHARS
			? `${body.slice(0, MAX_SKILL_BODY_CHARS)}\n\n… [skill body truncated]`
			: body;

	return {
		name: name.toLowerCase().replace(/[^a-z0-9_-]/g, '-'),
		description,
		body: clippedBody,
	};
}

function scanSkillsDirectory(
	dir: string,
	scope: SkillInfo['scope'],
): SkillInfo[] {
	if (!existsSync(dir)) return [];
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}

	const skills: SkillInfo[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const skillFile = join(dir, entry.name, 'SKILL.md');
		if (!existsSync(skillFile)) continue;
		try {
			const raw = readFileSync(skillFile, 'utf-8');
			const parsed = parseSkillMarkdown(raw, entry.name);
			skills.push({
				name: parsed.name,
				description: parsed.description,
				body: parsed.body,
				filePath: skillFile,
				scope,
			});
		} catch {
			continue;
		}
	}
	return skills;
}

export interface DiscoverSkillsOptions {
	cwd?: string;
	globalSkillsDir?: string;
	sharedGlobalSkillsDir?: string;
}

/**
 * Discovers SKILL.md skills across shared, global (~/.astra/skills), and workspace
 * (.astra/skills, .agents/skills) directories. Later roots override earlier ones.
 */
export function discoverSkills(options: DiscoverSkillsOptions = {}): SkillInfo[] {
	const cwd = options.cwd ?? process.cwd();
	const roots: Array<{ dir: string; scope: SkillInfo['scope'] }> = [
		{
			dir: options.sharedGlobalSkillsDir ?? join(homedir(), '.agents', 'skills'),
			scope: 'shared',
		},
		{
			dir: options.globalSkillsDir ?? GLOBAL_SKILLS_DIR,
			scope: 'global',
		},
		{
			dir: join(cwd, '.agents', 'skills'),
			scope: 'project',
		},
		{
			dir: join(cwd, '.astra', 'skills'),
			scope: 'project',
		},
	];

	const byName = new Map<string, SkillInfo>();
	for (const { dir, scope } of roots) {
		for (const skill of scanSkillsDirectory(dir, scope)) {
			byName.set(skill.name, skill);
		}
	}

	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function findSkill(
	name: string,
	options: DiscoverSkillsOptions = {},
): SkillInfo | undefined {
	const target = name.trim().toLowerCase();
	return discoverSkills(options).find((s) => s.name === target);
}

/**
 * Scaffolds a starter SKILL.md template under ~/.astra/skills/<name>/SKILL.md
 * (or custom baseDir for workspace/testing).
 */
export function scaffoldSkill(
	rawName: string,
	baseDir: string = GLOBAL_SKILLS_DIR,
): { name: string; filePath: string } {
	const name = rawName
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '');
	if (name === '') {
		throw new Error('Skill name must contain letters or numbers.');
	}

	const skillDir = join(baseDir, name);
	const filePath = join(skillDir, 'SKILL.md');
	if (existsSync(filePath)) {
		throw new Error(`Skill "${name}" already exists at ${filePath}`);
	}

	mkdirSync(skillDir, { recursive: true });
	const template = [
		'---',
		`name: ${name}`,
		`description: Describe when and how Astra should use the ${name} skill.`,
		'---',
		'',
		`# ${name}`,
		'',
		'Write clear, step-by-step instructions for Astra to follow when this skill is activated.',
		'',
		'## Steps',
		'1. Inspect the relevant files first using `glob`, `grep`, and `read`.',
		'2. Apply clean, minimal changes and verify with tests or build commands.',
		'',
	].join('\n');

	writeFileSync(filePath, template, 'utf-8');
	return { name, filePath };
}
