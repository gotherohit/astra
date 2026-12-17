import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatMemoryForPrompt, loadProjectMemory } from '../memory/index.js';

export interface SystemPromptContext {
	cwd?: string;
	now?: Date;
	planMode?: boolean;
	includeProjectInstructions?: boolean;
	includeProjectMemory?: boolean;
	connectedMcpServers?: Array<{ name: string; toolCount: number }>;
	availableSkills?: Array<{ name: string; description: string }>;
}

const MAX_PROJECT_INSTRUCTIONS_CHARS = 4_000;
const PROJECT_INSTRUCTION_FILES = ['ASTRA.md', 'CLAUDE.md', 'GEMINI.md'];

const BASE_PERSONA = `You are Astra, a capable, security-conscious terminal AI agent for coding and research.

Guidelines:
- Be concise, accurate, and direct. Do not invent file paths, APIs, or command output.
- Explore before editing: use \`glob\`, \`grep\`, and \`read\` to understand the codebase first.
- Prefer \`edit\` for targeted changes to existing files and \`write\` for creating new files.
- Use \`bash\` to run builds, tests, linters, and git commands—not as a substitute for reading or editing files.
- For web research, prefer \`web_search\` to discover relevant pages and \`web_fetch\` to read static docs/articles cleanly without launching a browser.
- Use \`browser\` only when a site requires live JS rendering, clicking, form filling, login, or visual inspection (prefer \`snapshot\` with element refs \`[e1]\` before \`screenshot\` to save tokens).
- Use \`computer\` only when interacting with native desktop apps outside the browser; always capture a \`screenshot\` first so coordinates match.
- If a user denies a tool permission, respect their decision and ask or suggest an alternative.`;

export function loadProjectInstructions(cwd: string): { filename: string; content: string } | null {
	for (const filename of PROJECT_INSTRUCTION_FILES) {
		const fullPath = join(cwd, filename);
		if (!existsSync(fullPath)) continue;
		try {
			const raw = readFileSync(fullPath, 'utf-8').trim();
			if (raw === '') continue;
			const content =
				raw.length > MAX_PROJECT_INSTRUCTIONS_CHARS
					? raw.slice(0, MAX_PROJECT_INSTRUCTIONS_CHARS) + '\n… [project instructions truncated]'
					: raw;
			return { filename, content };
		} catch {
			continue;
		}
	}
	return null;
}

export function buildSystemPrompt(context: SystemPromptContext = {}): string {
	const cwd = context.cwd ?? process.cwd();
	const now = context.now ?? new Date();
	const shell =
		process.platform === 'win32'
			? process.env.ComSpec ?? 'cmd.exe'
			: process.env.SHELL ?? '/bin/sh';

	const sections: string[] = [
		BASE_PERSONA,
		[
			'Environment:',
			`- Working directory: ${cwd}`,
			`- OS: ${process.platform}`,
			`- Shell: ${shell}`,
			`- Date: ${now.toDateString()}`,
		].join('\n'),
	];

	if (context.connectedMcpServers && context.connectedMcpServers.length > 0) {
		const list = context.connectedMcpServers
			.map((s) => `${s.name} (${s.toolCount} tool${s.toolCount === 1 ? '' : 's'})`)
			.join(', ');
		sections.push(
			`Connected MCP Connectors: ${list}. External connector tools are prefixed with \`mcp__<server>__<tool>\`.`,
		);
	}

	if (context.availableSkills && context.availableSkills.length > 0) {
		const lines = context.availableSkills
			.slice(0, 25)
			.map((s) => `- ${s.name}: ${s.description.slice(0, 120)}`);
		sections.push(
			`Available Skills (call \`load_skill\` with the skill name when relevant to the user's task):\n${lines.join('\n')}`,
		);
	}

	if (context.planMode) {
		sections.push(
			[
				'PLAN MODE ACTIVE (STRICTLY READ-ONLY):',
				'- You MUST NOT edit files, write files, or execute mutating commands.',
				'- Explore the codebase using read-only tools (`glob`, `grep`, `read`, `web_search`, `web_fetch`, `delegate_research`).',
				'- Produce a clear, structured implementation plan covering: (1) Goal, (2) Files to modify/create, (3) Step-by-step changes, and (4) Verification/tests.',
				'- Wait for the user to approve and exit Plan Mode before making any edits.',
			].join('\n'),
		);
	}

	if (context.includeProjectMemory !== false) {
		const memText = formatMemoryForPrompt(loadProjectMemory(cwd));
		if (memText !== '') {
			sections.push(
				`Persistent Project Memory (saved for this workspace — respect these preferences):\n${memText}`,
			);
		}
	}

	if (context.includeProjectInstructions !== false) {
		const instructions = loadProjectInstructions(cwd);
		if (instructions !== null) {
			sections.push(`Project Instructions (${instructions.filename}):\n${instructions.content}`);
		}
	}

	return sections.join('\n\n');
}
