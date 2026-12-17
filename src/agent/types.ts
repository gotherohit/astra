// Single source of truth for all shared types across the project.
// No React or Ink imports here — pure TypeScript only.

import type { LanguageModelUsage } from 'ai';

export type AppStatus =
	| 'idle'
	| 'running'
	| 'configuring'
	| 'selecting-model'
	| 'selecting-session'
	| 'managing-mcp'
	| 'voice';

export interface ToolMediaAttachment {
	base64: string;
	mediaType: string;
	caption?: string;
}

export type AgentEvent =
	| { type: 'tool-call'; toolName: string; input: unknown; summary?: string }
	| {
			type: 'tool-result';
			toolName: string;
			output: string;
			isError?: boolean;
			images?: ToolMediaAttachment[];
	  }
	| { type: 'notice'; message: string };

export type AgentActivity =
	| { phase: 'connecting'; step: number; detail?: string }
	| { phase: 'reasoning'; chars: number; preview?: string }
	| { phase: 'preparing-tool'; toolName: string; chars: number }
	| { phase: 'streaming'; chars: number }
	| { phase: 'running-tool'; toolName: string; summary: string };

export type Segment = { type: 'text'; text: string } | AgentEvent;

export type AttachmentKind = 'image' | 'pdf' | 'text';

export interface AttachmentSummary {
	name: string;
	kind: AttachmentKind;
	mediaType: string;
	sizeBytes: number;
}

export interface Attachment extends AttachmentSummary {
	/** Raw binary bytes for images and PDFs. */
	data?: Uint8Array;
	/** Decoded UTF-8 text content for text, code, CSV, Markdown, JSON, etc. */
	text?: string;
}

export interface ConversationTurn {
	id: string;
	userPrompt: string;
	agentResponse: string;
	segments?: Segment[];
	attachments?: AttachmentSummary[];
	usage?: LanguageModelUsage;
	durationMs?: number;
	timestamp: Date;
	isSystemNotice?: boolean;
}

export interface AgentInput {
	prompt: string;
	conversationHistory: ConversationTurn[];
	compactedSummary?: string;
	attachments?: Attachment[];
}

export interface AgentOutput {
	response: string;
	segments: Segment[];
	durationMs: number;
	usage?: LanguageModelUsage;
	aborted?: boolean;
}

export interface SessionUsage {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	turns: number;
}
