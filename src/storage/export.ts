import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConversationTurn, SessionUsage } from '../agent/types.js';
import { estimateCostUsd, formatCostUsd } from '../agent/cost.js';

export interface ExportableSession {
	id: string;
	cwd: string;
	title?: string;
	createdAt: Date;
	turns: ConversationTurn[];
	compactedSummary?: string;
	usage: SessionUsage;
	modelId?: string | null;
	providerId?: string | null;
}

export function exportSessionToMarkdown(session: ExportableSession): string {
	const realTurns = session.turns.filter((t) => !t.isSystemNotice);
	const estCost = estimateCostUsd(session.modelId, session.usage, session.providerId);
	const costStr = formatCostUsd(estCost);

	const lines: string[] = [
		`# ${session.title || 'Astra Session Export'}`,
		'',
		`- **Session ID:** \`${session.id}\``,
		`- **Workspace:** \`${session.cwd}\``,
		`- **Exported:** ${new Date().toISOString()}`,
		`- **Model:** ${session.providerId && session.modelId ? `${session.providerId}/${session.modelId}` : 'unknown'}`,
		`- **Usage:** ${session.usage.turns} turn(s) · ${session.usage.totalTokens.toLocaleString()} tokens${costStr ? ` (est. ${costStr})` : ''}`,
		'',
	];

	if (session.compactedSummary) {
		lines.push('## Compacted Working Memory', '', session.compactedSummary.trim(), '', '---', '');
	}

	realTurns.forEach((turn, idx) => {
		lines.push(`## Turn ${idx + 1}`, '');
		lines.push(`**User:**`, '', turn.userPrompt, '');

		const toolCalls = (turn.segments ?? []).filter((s) => s.type === 'tool-call');
		if (toolCalls.length > 0) {
			lines.push('<details>', `<summary>Tools used (${toolCalls.length})</summary>`, '');
			for (const tc of toolCalls) {
				if (tc.type === 'tool-call') {
					lines.push(`- \`${tc.toolName}\` — ${tc.summary ?? ''}`);
				}
			}
			lines.push('', '</details>', '');
		}

		lines.push('**Astra:**', '', turn.agentResponse, '');
		const turnCost = formatCostUsd(
			estimateCostUsd(session.modelId, turn.usage, session.providerId),
		);
		const meta: string[] = [];
		if (turn.usage?.totalTokens) meta.push(`${turn.usage.totalTokens.toLocaleString()} tok`);
		if (turnCost) meta.push(`est. ${turnCost}`);
		if (turn.durationMs) meta.push(`${(turn.durationMs / 1000).toFixed(1)}s`);
		if (meta.length > 0) {
			lines.push(`_${meta.join(' · ')}_`, '');
		}
		lines.push('---', '');
	});

	return lines.join('\n').trim() + '\n';
}

export function saveExportedSession(
	session: ExportableSession,
	targetDir: string = session.cwd,
): { filePath: string; markdown: string } {
	const markdown = exportSessionToMarkdown(session);
	const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
	const filePath = join(targetDir, `astra-session-${stamp}.md`);
	writeFileSync(filePath, markdown, 'utf-8');
	return { filePath, markdown };
}
