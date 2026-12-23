import type { ConversationTurn } from './types.js';

/**
 * How a message from Astra itself (not from the model) is shown:
 * - `line`: a short confirmation of a command, one dim line
 * - `card`: information the user asked for with a command
 * - `error`: something failed; a normal prompt stays visible above it
 */
export type NoticeStyle = 'line' | 'card' | 'error';

const MAX_LINE_CHARS = 160;

export function getNoticeStyle(turn: ConversationTurn): NoticeStyle | null {
	if (!turn.isSystemNotice) return null;
	const message = turn.agentResponse.trim();
	if (message.startsWith('⚠') || !turn.userPrompt.startsWith('/')) return 'error';
	return message.includes('\n') || message.length > MAX_LINE_CHARS ? 'card' : 'line';
}

/**
 * Command replies describe one moment ("effort is high"), so a resumed session must not
 * show them as if they were still true. The summary note explains why older turns are gone.
 */
export function isWorthSaving(turn: ConversationTurn): boolean {
	const style = getNoticeStyle(turn);
	return style === null || style === 'error' || turn.userPrompt.startsWith('/compact');
}
