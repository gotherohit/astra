import { execFileSync } from 'node:child_process';

export function getWorkspaceGitDiff(cwd: string): string {
	const runGit = (args: string[]): string =>
		execFileSync('git', args, {
			cwd,
			encoding: 'utf-8',
			timeout: 5_000,
			stdio: ['ignore', 'pipe', 'pipe'],
		}).trim();

	try {
		const inside = runGit(['rev-parse', '--is-inside-work-tree']);
		if (inside !== 'true') {
			return 'Current directory is not inside a git repository.';
		}
	} catch {
		return 'Current directory is not inside a git repository (or git is not installed).';
	}

	try {
		const status = runGit(['status', '--short']);
		if (status === '') {
			return 'Working tree is clean — no uncommitted changes.';
		}
		const stat = runGit(['diff', '--stat']);
		const stagedStat = runGit(['diff', '--cached', '--stat']);

		const sections: string[] = [`Git status:\n${status}`];
		if (stat !== '') sections.push(`Unstaged diff:\n${stat}`);
		if (stagedStat !== '') sections.push(`Staged diff:\n${stagedStat}`);
		return sections.join('\n\n');
	} catch (err) {
		return `Error reading git diff: ${err instanceof Error ? err.message : String(err)}`;
	}
}
