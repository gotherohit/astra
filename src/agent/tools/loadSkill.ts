import { z } from 'zod';
import { discoverSkills, findSkill } from '../../skills/index.js';
import type { AstraTool, ToolContext } from './index.js';

const loadSkillInputSchema = z.object({
	name: z
		.string()
		.min(1)
		.describe('Exact skill name to load (from the Available Skills list in the system prompt).'),
});

type LoadSkillInput = z.infer<typeof loadSkillInputSchema>;

export const loadSkillTool: AstraTool<LoadSkillInput> = {
	name: 'load_skill',
	description:
		'Load the full SKILL.md instructions for an installed skill when the user request matches its description.',
	inputSchema: loadSkillInputSchema,
	readOnly: true,
	parallelSafe: true,
	requiresPermission: false,
	describeCall: ({ name }) => name,

	run: async ({ name }: LoadSkillInput, ctx: ToolContext): Promise<string> => {
		const skill = findSkill(name, { cwd: ctx.cwd });
		if (!skill) {
			const available = discoverSkills({ cwd: ctx.cwd }).map((s) => s.name);
			const hint =
				available.length > 0
					? ` Available skills: ${available.join(', ')}.`
					: ' No skills are currently installed.';
			return `Error: Skill "${name}" not found.${hint}`;
		}
		return [
			`# Skill: ${skill.name}`,
			`Source: ${skill.filePath} (${skill.scope})`,
			`Description: ${skill.description}`,
			'',
			skill.body,
		].join('\n');
	},
};
