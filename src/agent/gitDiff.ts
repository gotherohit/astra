import { execFileSync } from 'node:child_process';

const MAX_PATCH_CHARS = 60_000;

export interface DetailedGitDiff {
	isGitRepo: boolean;
	clean: boolean;
	status: string;
	stat: string;
	patch: string;
	truncated: boolean;
	error?: string;
}

export function getWorkspaceGitDiffDetailed(cwd: string): DetailedGitDiff {
	const runGit = (args: string[]): string =>
		execFileSync('git', args, {
			cwd,
			encoding: 'utf-8',
			timeout: 5_000,
			maxBuffer: 2 * 1024 * 1024,
			stdio: ['ignore', 'pipe', 'pipe'],
		}).trimEnd();

	try {
		const inside = runGit(['rev-parse', '--is-inside-work-tree']).trim();
		if (inside !== 'true') {
			return {
				isGitRepo: false,
				clean: true,
				status: '',
				stat: '',
				patch: '',
				truncated: false,
				error: 'Current directory is not inside a git repository.',
			};
		}
	} catch {
		return {
			isGitRepo: false,
			clean: true,
			status: '',
			stat: '',
			patch: '',
			truncated: false,
			error: 'Current directory is not inside a git repository (or git is not installed).',
		};
	}

	try {
		const status = runGit(['status', '--short']);
		if (status.trim() === '') {
			return {
				isGitRepo: true,
				clean: true,
				status: '',
				stat: '',
				patch: '',
				truncated: false,
			};
		}

		const unstagedStat = runGit(['diff', '--stat']);
		const stagedStat = runGit(['diff', '--cached', '--stat']);
		const statParts = [
			unstagedStat ? `Unstaged:\n${unstagedStat}` : '',
			stagedStat ? `Staged:\n${stagedStat}` : '',
		].filter(Boolean);

		const unstagedPatch = runGit(['diff', '--no-color']);
		const stagedPatch = runGit(['diff', '--cached', '--no-color']);
		const combinedPatch = [unstagedPatch, stagedPatch].filter(Boolean).join('\n\n');
		const truncated = combinedPatch.length > MAX_PATCH_CHARS;
		const patch = truncated
			? `${combinedPatch.slice(0, MAX_PATCH_CHARS)}\n\n… [diff truncated at ${MAX_PATCH_CHARS} characters]`
			: combinedPatch;

		return {
			isGitRepo: true,
			clean: false,
			status,
			stat: statParts.join('\n\n'),
			patch,
			truncated,
		};
	} catch (err) {
		return {
			isGitRepo: true,
			clean: true,
			status: '',
			stat: '',
			patch: '',
			truncated: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export function getWorkspaceGitDiff(cwd: string): string {
	const d = getWorkspaceGitDiffDetailed(cwd);
	if (d.error) return d.error;
	if (d.clean) return 'Working tree is clean — no uncommitted changes.';
	const sections: string[] = [`Git status:\n${d.status}`];
	if (d.stat) sections.push(d.stat);
	return sections.join('\n\n');
}
