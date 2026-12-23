// Single source of truth for all shared types across the project.
// No React or Ink imports here — pure TypeScript only.

import type { LanguageModelUsage, ModelMessage } from 'ai';

export type AppStatus =
	| 'idle'
	| 'running'
	| 'configuring'
	| 'selecting-model'
	| 'editing-provider'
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
	/** Exact messages of this turn (prompt, reasoning, tool calls and results), replayed later. */
	modelMessages?: ModelMessage[];
	/** "provider/model" that produced `modelMessages`. */
	modelRef?: string;
	/** Cost at the price of the model that ran this turn. */
	costUsd?: number;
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
	messages?: ModelMessage[];
	/**
	 * Set when the context filled up mid-run. It covers every earlier turn, so callers
	 * must store it and drop those turns.
	 */
	compactedSummary?: string;
}

export interface SessionUsage {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	turns: number;
	/** Input tokens served from the provider's prompt cache. */
	cachedInputTokens?: number;
	costUsd?: number;
}
