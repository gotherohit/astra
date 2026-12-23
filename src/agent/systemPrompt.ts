import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { formatMemoryForPrompt, loadProjectMemory } from '../memory/index.js';
import type { SandboxMode } from '../config/config.js';
import { getShell } from './shell.js';

export interface SystemPromptContext {
	cwd?: string;
	now?: Date;
	planMode?: boolean;
	/** Active shell sandbox, when one is really in effect. */
	sandbox?: SandboxMode;
	includeProjectInstructions?: boolean;
	includeProjectMemory?: boolean;
	connectedMcpServers?: Array<{ name: string; toolCount: number }>;
	availableSkills?: Array<{ name: string; description: string }>;
}

const MAX_PROJECT_INSTRUCTIONS_CHARS = 32_000;
const PROJECT_INSTRUCTION_FILES = ['ASTRA.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];

const BASE_PERSONA = `You are Astra, a capable, security-conscious terminal AI agent for coding and research.

Guidelines:
- Be concise, accurate, and direct. Do not invent file paths, APIs, or command output.
- Explore before editing: use \`glob\`, \`grep\`, and \`read\` to understand the codebase first.
- Prefer \`edit\` for targeted changes to existing files and \`write\` for creating new files.
- Use \`bash\` to run builds, tests, linters, and git commands—not as a substitute for reading or editing files. Start dev servers and watchers with \`background: true\` and manage them with \`process\`.
- For web research, prefer \`web_search\` to discover relevant pages and \`web_fetch\` to read static docs/articles cleanly without launching a browser.
- Use \`browser\` only when a site requires live JS rendering, clicking, form filling, login, or visual inspection (prefer \`snapshot\` with element refs \`[e1]\` before \`screenshot\` to save tokens).
- Use \`computer\` only when interacting with native desktop apps outside the browser; always capture a \`screenshot\` first so coordinates match.
- If a user denies a tool permission, respect their decision and ask or suggest an alternative.`;

export interface ProjectInstructions {
	filename: string;
	content: string;
}

/** From the git root down to `cwd`, so the most specific file comes last and wins. */
function instructionDirs(cwd: string): string[] {
	const dirs: string[] = [];
	for (let dir = cwd; ; dir = dirname(dir)) {
		dirs.unshift(dir);
		if (existsSync(join(dir, '.git'))) return dirs;
		if (dirname(dir) === dir) return [cwd]; // not a git repo: only this folder counts
	}
}

/**
 * Loads instruction files: the user's own `~/.astra/AGENTS.md`, then one per folder
 * (ASTRA.md, else AGENTS.md, CLAUDE.md or GEMINI.md) between the git root and `cwd`.
 */
export function loadProjectInstructions(cwd: string): ProjectInstructions[] {
	const root = resolve(cwd);
	const candidates = [
		[join(homedir(), '.astra', 'AGENTS.md')],
		...instructionDirs(root).map((dir) => PROJECT_INSTRUCTION_FILES.map((f) => join(dir, f))),
	];
	const found: ProjectInstructions[] = [];
	let remaining = MAX_PROJECT_INSTRUCTIONS_CHARS;
	// Nearest first, so an oversized parent file is what gets cut.
	for (const paths of candidates.reverse()) {
		for (const path of paths) {
			let raw: string;
			try {
				raw = readFileSync(path, 'utf-8').trim();
			} catch {
				continue;
			}
			if (raw === '') continue;
			if (remaining > 0) {
				const content =
					raw.length > remaining ? `${raw.slice(0, remaining)}\n… [project instructions truncated]` : raw;
				remaining -= content.length;
				found.unshift({ filename: relative(root, path).replace(/\\/g, '/'), content });
			}
			break;
		}
	}
	return found;
}

export function buildSystemPrompt(context: SystemPromptContext = {}): string {
	const cwd = context.cwd ?? process.cwd();
	const now = context.now ?? new Date();

	const sections: string[] = [
		BASE_PERSONA,
		[
			'Environment:',
			`- Working directory: ${cwd}`,
			`- OS: ${process.platform}`,
			`- Shell used by \`bash\`: ${getShell().label}`,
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

	if (context.sandbox && context.sandbox !== 'off') {
		sections.push(
			`Shell sandbox: ${context.sandbox}. Commands have no network access and ` +
				(context.sandbox === 'workspace-write' ? 'can write only inside the workspace' : 'cannot write files') +
				'. If a command fails because of that, retry it with `unsandboxed: true` so the user can approve it.',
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
		for (const { filename, content } of loadProjectInstructions(cwd)) {
			sections.push(`Project Instructions (${filename}):\n${content}`);
		}
	}

	return sections.join('\n\n');
}
