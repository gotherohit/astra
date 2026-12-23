import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/* eslint-disable @typescript-eslint/no-explicit-any -- request bodies are inspected freely in tests */
export interface RecordedRequest {
	path: string;
	headers: IncomingHttpHeaders;
	body: any;
}

export interface Reply {
	text?: string;
	/** Send the text a few characters at a time, like a real model (OpenAI format). */
	isSlow?: boolean;
	reasoning?: string;
	toolCalls?: Array<{ name: string; input: unknown }>;
	/** Fail instead of answering. */
	error?: { status: number; message: string };
	inputTokens?: number;
	cachedTokens?: number;
}

export type Responder = (body: any, index: number) => Reply;

/** A local HTTP server that speaks both the OpenAI and the Anthropic wire format. */
export async function startMockProvider(respond: Responder, models: string[] = ['mock-1', 'mock-2']) {
	const requests: RecordedRequest[] = [];
	const server = createServer((req, res) => {
		let raw = '';
		req.on('data', (c) => (raw += c));
		req.on('end', () => {
			const path = req.url ?? '';
			if (path.endsWith('/models')) {
				requests.push({ path, headers: req.headers, body: null });
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
				return;
			}
			const body = JSON.parse(raw);
			const index = requests.filter((r) => r.body).length;
			requests.push({ path, headers: req.headers, body });
			// Like a real provider, report roughly what was sent unless the test says otherwise.
			const reply = { inputTokens: Math.ceil(raw.length / 4), ...respond(body, index) };
			if (reply.error) {
				res.writeHead(reply.error.status, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: { message: reply.error.message, type: 'invalid_request_error' } }));
				return;
			}
			const write = path.endsWith('/messages') ? writeAnthropic : writeOpenAI;
			void write(res, body, reply, index);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return {
		origin,
		requests,
		chats: () => requests.filter((r) => r.body),
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

async function writeOpenAI(res: ServerResponse, body: any, reply: Reply, index: number): Promise<void> {
	const usage = {
		prompt_tokens: reply.inputTokens ?? 0,
		completion_tokens: 10,
		total_tokens: (reply.inputTokens ?? 0) + 10,
		prompt_tokens_details: { cached_tokens: reply.cachedTokens ?? 0 },
	};
	const toolCalls = (reply.toolCalls ?? []).map((t, i) => ({
		index: i,
		id: `call_${index}_${i}`,
		type: 'function',
		function: { name: t.name, arguments: JSON.stringify(t.input) },
	}));
	const finish = toolCalls.length > 0 ? 'tool_calls' : 'stop';
	const base = { id: `r${index}`, created: 1, model: body.model };
	if (!body.stream) {
		res.writeHead(200, { 'content-type': 'application/json' });
		const message = { role: 'assistant', content: reply.text ?? '', ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
		res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }], usage }));
		return;
	}
	res.writeHead(200, { 'content-type': 'text/event-stream' });
	const send = (delta: object, finish_reason: string | null = null, extra: object = {}) =>
		res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`);
	if (reply.reasoning) send({ role: 'assistant', reasoning_content: reply.reasoning });
	if (reply.text && !reply.isSlow) send({ role: 'assistant', content: reply.text });
	for (let i = 0; reply.text && reply.isSlow && i < reply.text.length; i += 12) {
		send({ role: 'assistant', content: reply.text.slice(i, i + 12) });
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	if (toolCalls.length > 0) send({ tool_calls: toolCalls });
	send({}, finish, { usage });
	res.end('data: [DONE]\n\n');
}

function writeAnthropic(res: ServerResponse, body: any, reply: Reply, index: number): void {
	const blocks: any[] = [];
	if (reply.reasoning) blocks.push({ type: 'thinking', thinking: reply.reasoning, signature: `sig_${index}` });
	if (reply.text) blocks.push({ type: 'text', text: reply.text });
	(reply.toolCalls ?? []).forEach((t, i) => blocks.push({ type: 'tool_use', id: `toolu_${index}_${i}`, name: t.name, input: t.input }));
	const stop_reason = reply.toolCalls?.length ? 'tool_use' : 'end_turn';
	const usage = { input_tokens: reply.inputTokens ?? 0, cache_read_input_tokens: reply.cachedTokens ?? 0, cache_creation_input_tokens: 0, output_tokens: 10 };
	const message = { id: `m${index}`, type: 'message', role: 'assistant', model: body.model, stop_sequence: null, usage };
	if (!body.stream) {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ ...message, content: blocks, stop_reason }));
		return;
	}
	res.writeHead(200, { 'content-type': 'text/event-stream' });
	const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
	send('message_start', { message: { ...message, content: [], stop_reason: null } });
	blocks.forEach((b, i) => {
		const start = b.type === 'tool_use' ? { ...b, input: {} } : b.type === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' };
		send('content_block_start', { index: i, content_block: start });
		if (b.type === 'text') send('content_block_delta', { index: i, delta: { type: 'text_delta', text: b.text } });
		if (b.type === 'tool_use') send('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
		if (b.type === 'thinking') {
			send('content_block_delta', { index: i, delta: { type: 'thinking_delta', thinking: b.thinking } });
			send('content_block_delta', { index: i, delta: { type: 'signature_delta', signature: b.signature } });
		}
		send('content_block_stop', { index: i });
	});
	send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } });
	send('message_stop', {});
	res.end();
}
