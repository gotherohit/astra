import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	discoverSkills,
	findSkill,
	parseSkillMarkdown,
	scaffoldSkill,
} from './index.js';
import { dispatch } from '../agent/tools/index.js';

describe('skills engine & load_skill tool', () => {
	let tempRoot: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), 'astra-skills-test-'));
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	test('parseSkillMarkdown parses YAML frontmatter and falls back cleanly when omitted', () => {
		const parsed = parseSkillMarkdown(
			'---\nname: code-review\ndescription: "Review git diffs carefully"\n---\n\n# Steps\n1. Run git diff',
			'fallback',
		);
		expect(parsed.name).toBe('code-review');
		expect(parsed.description).toBe('Review git diffs carefully');
		expect(parsed.body).toContain('1. Run git diff');

		const minimal = parseSkillMarkdown('# Quick Checklist\nDo X then Y', 'quick-check');
		expect(minimal.name).toBe('quick-check');
		expect(minimal.description).toBe('Quick Checklist');
	});

	test('discoverSkills merges global and project skills with project override precedence', () => {
		const globalDir = join(tempRoot, 'global-skills');
		const sharedDir = join(tempRoot, 'shared-skills');
		const workspace = join(tempRoot, 'workspace');

		mkdirSync(join(globalDir, 'review'), { recursive: true });
		writeFileSync(
			join(globalDir, 'review', 'SKILL.md'),
			'---\nname: review\ndescription: Global review\n---\nGlobal body',
			'utf-8',
		);

		mkdirSync(join(workspace, '.astra', 'skills', 'review'), { recursive: true });
		writeFileSync(
			join(workspace, '.astra', 'skills', 'review', 'SKILL.md'),
			'---\nname: review\ndescription: Project review\n---\nProject body',
			'utf-8',
		);

		mkdirSync(join(workspace, '.astra', 'skills', 'deploy'), { recursive: true });
		writeFileSync(
			join(workspace, '.astra', 'skills', 'deploy', 'SKILL.md'),
			'---\nname: deploy\ndescription: Deploy app\n---\nDeploy steps',
			'utf-8',
		);

		const skills = discoverSkills({
			cwd: workspace,
			globalSkillsDir: globalDir,
			sharedGlobalSkillsDir: sharedDir,
		});
		expect(skills.map((s) => s.name)).toEqual(['deploy', 'review']);
		const review = skills.find((s) => s.name === 'review');
		expect(review?.scope).toBe('project');
		expect(review?.body).toBe('Project body');

		const found = findSkill('deploy', {
			cwd: workspace,
			globalSkillsDir: globalDir,
			sharedGlobalSkillsDir: sharedDir,
		});
		expect(found?.description).toBe('Deploy app');
	});

	test('scaffoldSkill creates a valid SKILL.md and load_skill tool reads workspace skills', async () => {
		const workspace = join(tempRoot, 'workspace');
		const projectSkillsDir = join(workspace, '.astra', 'skills');

		const created = scaffoldSkill('My Audit Skill!', projectSkillsDir);
		expect(created.name).toBe('my-audit-skill');
		expect(existsSync(created.filePath)).toBe(true);

		const loaded = await dispatch(
			'load_skill',
			{ name: 'my-audit-skill' },
			{ cwd: workspace },
		);
		expect(loaded).toContain('# Skill: my-audit-skill');
		expect(loaded).toContain('## Steps');
	});
});
