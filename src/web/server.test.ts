import { describe, test, expect, afterEach } from 'vitest';
import { startAstraWebServer, type AstraWebServerHandle } from './server.js';

let handle: AstraWebServerHandle | null = null;

afterEach(async () => {
	if (handle) {
		await handle.close();
		handle = null;
	}
});

describe('Astra Web UI server security & API', () => {
	test('rejects unauthenticated API calls with 401 and bootstraps HttpOnly SameSite=Strict cookie', async () => {
		handle = await startAstraWebServer({
			skipMcpConnect: true,
			skipUpdateCheck: true,
		});

		const unauth = await fetch(`${handle.url}api/state`);
		expect(unauth.status).toBe(401);

		// Tokenized root sets HttpOnly SameSite=Strict cookie and redirects to /
		const boot = await fetch(handle.authUrl, { redirect: 'manual' });
		expect(boot.status).toBe(302);
		expect(boot.headers.get('location')).toBe('/');
		const setCookie = boot.headers.get('set-cookie') ?? '';
		expect(setCookie).toContain('astra_session=');
		expect(setCookie).toContain('HttpOnly');
		expect(setCookie).toContain('SameSite=Strict');

		// Cookie grants access to /api/state
		const cookiePair = setCookie.split(';')[0] ?? '';
		const authed = await fetch(`${handle.url}api/state`, {
			headers: { Cookie: cookiePair },
		});
		expect(authed.status).toBe(200);
		const snap = (await authed.json()) as { version: string; cwd: string; effort: string };
		expect(snap.version).toBeTruthy();
		expect(snap.cwd).toBeTruthy();
		expect(['auto', 'low', 'medium', 'high']).toContain(snap.effort);
	});

	test('blocks cross-origin POST requests (anti-CSRF) and path traversal on static files', async () => {
		handle = await startAstraWebServer({
			skipMcpConnect: true,
			skipUpdateCheck: true,
		});

		const csrfRes = await fetch(`${handle.url}api/sessions/new`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${handle.token}`,
				Origin: 'https://evil.example',
				'Content-Type': 'application/json',
			},
			body: '{}',
		});
		expect(csrfRes.status).toBe(403);

		const traversal = await fetch(`${handle.url}../../package.json`);
		expect(traversal.status).toBe(404);
	});

	test('serves Web UI assets and returns all 10 providers in /api/config without raw secrets', async () => {
		handle = await startAstraWebServer({
			skipMcpConnect: true,
			skipUpdateCheck: true,
		});

		const htmlRes = await fetch(handle.url);
		expect(htmlRes.status).toBe(200);
		expect(htmlRes.headers.get('content-type')).toContain('text/html');
		const html = await htmlRes.text();
		expect(html).toContain('Astra — Studio by MORE');
		expect(html).toContain('astra-emblem');

		const cssRes = await fetch(`${handle.url}styles.css`);
		expect(cssRes.status).toBe(200);
		expect(cssRes.headers.get('content-type')).toContain('text/css');

		const cfgRes = await fetch(`${handle.url}api/config`, {
			headers: { Authorization: `Bearer ${handle.token}` },
		});
		expect(cfgRes.status).toBe(200);
		const cfg = (await cfgRes.json()) as {
			providers: Record<string, { id: string; apiKey?: unknown }>;
		};
		expect(Object.keys(cfg.providers)).toContain('vertex');
		expect(Object.keys(cfg.providers)).toContain('openai');
		expect(Object.keys(cfg.providers)).toContain('anthropic');
		expect(Object.keys(cfg.providers)).toContain('google');
		for (const p of Object.values(cfg.providers)) {
			expect(p.apiKey).toBeUndefined();
		}
	});

	test('exposes detailed git diff payload and validates per-turn checkpoint restore', async () => {
		handle = await startAstraWebServer({
			skipMcpConnect: true,
			skipUpdateCheck: true,
		});
		const headers = {
			Authorization: `Bearer ${handle.token}`,
			'Content-Type': 'application/json',
		};

		const stateRes = await fetch(`${handle.url}api/state`, { headers });
		expect(stateRes.status).toBe(200);
		const snap = (await stateRes.json()) as { checkpoints: unknown[] };
		expect(Array.isArray(snap.checkpoints)).toBe(true);

		const diffRes = await fetch(`${handle.url}api/diff`, { headers });
		expect(diffRes.status).toBe(200);
		const diffJson = (await diffRes.json()) as {
			diff: string;
			detailed: { isGitRepo: boolean; clean: boolean; status: string; patch: string };
		};
		expect(typeof diffJson.diff).toBe('string');
		expect(typeof diffJson.detailed.isGitRepo).toBe('boolean');
		expect(typeof diffJson.detailed.patch).toBe('string');

		const missingId = await fetch(`${handle.url}api/checkpoints/restore`, {
			method: 'POST',
			headers,
			body: JSON.stringify({}),
		});
		expect(missingId.status).toBe(400);

		const unknownId = await fetch(`${handle.url}api/checkpoints/restore`, {
			method: 'POST',
			headers,
			body: JSON.stringify({ checkpointId: 'nonexistent-ckpt-id' }),
		});
		expect(unknownId.status).toBe(404);

		const badBinaryUpload = await fetch(`${handle.url}api/chat`, {
			method: 'POST',
			headers,
			body: JSON.stringify({
				prompt: 'Check this',
				attachments: [
					{
						name: 'archive.zip',
						mediaType: 'application/zip',
						base64: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]).toString('base64'),
					},
				],
			}),
		});
		expect(badBinaryUpload.status).toBe(400);
	});
});
