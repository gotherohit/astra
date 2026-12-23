import { spawnSync } from 'node:child_process';
import { getNoticeStyle } from '../agent/notices.js';
import type { ConversationTurn } from '../agent/types.js';

export type CopyTarget = 'answer' | 'code' | 'prompt';

/** The text `/copy` means, or null when this session has none yet. */
export function findTextToCopy(history: ConversationTurn[], target: CopyTarget): string | null {
	const newestFirst = [...history].reverse();
	if (target === 'prompt') {
		// Prompts that failed count too: those are the ones worth sending again.
		const turn = newestFirst.find((t) => !['line', 'card'].includes(getNoticeStyle(t) ?? ''));
		return turn?.userPrompt ?? null;
	}
	const answers = newestFirst.filter((t) => !t.isSystemNotice && t.agentResponse.trim() !== '');
	if (target === 'answer') return answers[0]?.agentResponse ?? null;
	for (const { agentResponse } of answers) {
		const blocks = [...agentResponse.matchAll(/^[ \t]*```[^\n`]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm)];
		const last = blocks.at(-1)?.[1];
		if (last !== undefined) return last.replace(/\r?\n$/, '');
	}
	return null;
}

interface ClipboardTool {
	file: string;
	args: string[];
	encoding: BufferEncoding;
}

// Base64 keeps every character intact, whatever code page the console uses.
const WINDOWS_TOOL: ClipboardTool = {
	file: 'powershell.exe',
	args: [
		'-NoProfile',
		'-NonInteractive',
		'-Command',
		'Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())))',
	],
	encoding: 'base64',
};

function getClipboardTools(): ClipboardTool[] {
	if (process.platform === 'win32') return [WINDOWS_TOOL];
	if (process.platform === 'darwin') return [{ file: 'pbcopy', args: [], encoding: 'utf8' }];
	return [
		{ file: 'wl-copy', args: [], encoding: 'utf8' },
		{ file: 'xclip', args: ['-selection', 'clipboard'], encoding: 'utf8' },
		{ file: 'xsel', args: ['--clipboard', '--input'], encoding: 'utf8' },
		WINDOWS_TOOL, // WSL
	];
}

/**
 * Puts text on the clipboard. Over SSH the tools here would fill the clipboard of the
 * remote computer, so the terminal itself is asked instead (OSC 52).
 */
export function copyToClipboard(text: string, writeToTerminal: (data: string) => void): 'copied' | 'sent' {
	const isRemote = Boolean(process.env.SSH_TTY ?? process.env.SSH_CONNECTION);
	for (const { file, args, encoding } of isRemote ? [] : getClipboardTools()) {
		const result = spawnSync(file, args, {
			input: Buffer.from(text, 'utf8').toString(encoding),
			stdio: ['pipe', 'ignore', 'ignore'],
			timeout: 10_000,
			windowsHide: true,
		});
		if (!result.error && result.status === 0) return 'copied';
	}
	writeToTerminal(`\u001B]52;c;${Buffer.from(text, 'utf8').toString('base64')}\u0007`);
	return 'sent';
}

const NAMES: Record<CopyTarget, string> = {
	answer: 'the last answer',
	code: 'the last code block',
	prompt: 'your last prompt',
};

export function runCopyCommand(
	history: ConversationTurn[],
	target: CopyTarget,
	writeToTerminal: (data: string) => void,
): string {
	const text = findTextToCopy(history, target);
	if (text === null) {
		return target === 'code' ? 'No code block in this session yet.' : 'Nothing to copy yet.';
	}
	const size = `${text.length.toLocaleString()} characters`;
	return copyToClipboard(text, writeToTerminal) === 'copied'
		? `Copied ${NAMES[target]} (${size}).`
		: `Sent ${NAMES[target]} (${size}) to your terminal. Not every terminal allows copying this way.`;
}
