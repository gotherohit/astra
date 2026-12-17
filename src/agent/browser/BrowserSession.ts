import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright-core';

export interface BrowserSnapshotElement {
	ref: string;
	tag: string;
	role: string;
	label: string;
	href?: string;
	value?: string;
	disabled?: boolean;
}

export interface BrowserSnapshotResult {
	url: string;
	title: string;
	viewport: { width: number; height: number };
	elements: BrowserSnapshotElement[];
	textExcerpt: string;
}

export interface BrowserScreenshotResult {
	url: string;
	title: string;
	width: number;
	height: number;
	base64: string;
	mediaType: 'image/jpeg' | 'image/png';
	savedPath: string;
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_ELEMENTS = 100;
const MAX_TEXT_EXCERPT = 3_500;

/**
 * Validates that a browser navigation URL is safe (http/https only, blocks
 * file://, javascript:, data:, and cloud metadata endpoints).
 */
export function validateBrowserUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
	const trimmed = rawUrl.trim();
	if (trimmed === '') {
		return { ok: false, error: 'URL cannot be empty.' };
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		// Allow bare domains like "example.com" -> "https://example.com"
		if (/^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(trimmed)) {
			try {
				parsed = new URL(`https://${trimmed}`);
			} catch {
				return { ok: false, error: `Invalid URL: "${rawUrl}"` };
			}
		} else {
			return { ok: false, error: `Invalid URL: "${rawUrl}"` };
		}
	}

	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		return {
			ok: false,
			error: `Blocked protocol "${parsed.protocol}" — only http:// and https:// are allowed.`,
		};
	}

	const host = parsed.hostname.toLowerCase();
	if (
		host === '169.254.169.254' ||
		host === 'metadata.google.internal' ||
		host === 'metadata.goog'
	) {
		return { ok: false, error: `Blocked cloud metadata host "${host}".` };
	}

	return { ok: true, url: parsed.toString() };
}

/**
 * Locates an existing Chromium-based browser on Windows, macOS, or Linux so
 * Astra does not require a 300MB Playwright browser download.
 */
export function detectSystemBrowserExecutable(): string | undefined {
	const envPath = process.env.ASTRA_BROWSER_PATH?.trim();
	if (envPath && existsSync(envPath)) {
		return envPath;
	}

	const candidates: string[] = [];
	if (process.platform === 'win32') {
		const programFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files';
		const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
		const localAppData = process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local');
		candidates.push(
			join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
			join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
			join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
			join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
			join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
			join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
			join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
		);
	} else if (process.platform === 'darwin') {
		candidates.push(
			'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
			'/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
			'/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
			'/Applications/Chromium.app/Contents/MacOS/Chromium',
		);
	} else {
		candidates.push(
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser',
			'/usr/bin/microsoft-edge',
			'/usr/bin/brave-browser',
			'/snap/bin/chromium',
		);
	}

	return candidates.find((p) => existsSync(p));
}

export class BrowserSession {
	private browser: Browser | null = null;
	private context: BrowserContext | null = null;
	private activePage: Page | null = null;
	private headless = false;

	isOpen(): boolean {
		return this.browser !== null && this.browser.isConnected();
	}

	async ensurePage(options?: { headless?: boolean }): Promise<Page> {
		if (this.activePage && !this.activePage.isClosed() && this.isOpen()) {
			return this.activePage;
		}

		const wantHeadless =
			options?.headless ??
			(process.env.ASTRA_BROWSER_HEADLESS === '1' ||
				process.env.ASTRA_BROWSER_HEADLESS === 'true');
		this.headless = wantHeadless;

		const { chromium } = await import('playwright-core');
		const executablePath = detectSystemBrowserExecutable();

		if (!this.isOpen()) {
			try {
				this.browser = await chromium.launch({
					headless: this.headless,
					...(executablePath ? { executablePath } : {}),
					args: [
						'--disable-blink-features=AutomationControlled',
						'--no-first-run',
						'--no-default-browser-check',
					],
				});
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				throw new Error(
					`Failed to launch browser (${executablePath ?? 'playwright chromium'}). ` +
						`Install Chrome/Edge, set ASTRA_BROWSER_PATH, or run "npx playwright install chromium". Details: ${detail}`,
				);
			}
		}

		if (!this.context && this.browser) {
			this.context = await this.browser.newContext({
				viewport: DEFAULT_VIEWPORT,
			});
		}

		const pages = (this.context?.pages() ?? []).filter((p) => !p.isClosed());
		this.activePage = pages[0] ?? (await this.context!.newPage());
		this.activePage.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
		return this.activePage;
	}

	async navigate(url: string, options?: { headless?: boolean; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }): Promise<BrowserSnapshotResult> {
		const check = validateBrowserUrl(url);
		if (!check.ok) {
			throw new Error(check.error);
		}
		const page = await this.ensurePage({ headless: options?.headless });
		await page.goto(check.url, {
			waitUntil: options?.waitUntil ?? 'domcontentloaded',
			timeout: 25_000,
		});
		// Brief settle for client-side hydration
		await page.waitForTimeout(350);
		return this.snapshot();
	}

	async snapshot(): Promise<BrowserSnapshotResult> {
		const page = await this.ensurePage();
		const url = page.url();
		const title = await page.title().catch(() => '');
		const viewport = page.viewportSize() ?? DEFAULT_VIEWPORT;

		const data = await page.evaluate(
			({ maxElements, maxText }) => {
				/* eslint-disable @typescript-eslint/no-explicit-any */
				const win = globalThis as any;
				const doc = win.document;
				// Clear previous refs
				doc.querySelectorAll('[data-astra-ref]').forEach((el: any) => {
					el.removeAttribute('data-astra-ref');
				});

				const selector = [
					'a[href]',
					'button',
					'input:not([type="hidden"])',
					'textarea',
					'select',
					'[role="button"]',
					'[role="link"]',
					'[role="textbox"]',
					'[role="combobox"]',
					'[role="tab"]',
					'[role="menuitem"]',
					'[contenteditable="true"]',
				].join(',');

				const nodes = Array.from(doc.querySelectorAll(selector)) as any[];
				const elements: Array<{
					ref: string;
					tag: string;
					role: string;
					label: string;
					href?: string;
					value?: string;
					disabled?: boolean;
				}> = [];

				let idx = 1;
				for (const el of nodes) {
					if (elements.length >= maxElements) break;
					const rect = el.getBoundingClientRect();
					if (rect.width <= 0 || rect.height <= 0) continue;
					const style = win.getComputedStyle(el);
					if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') {
						continue;
					}

					const ref = `e${idx++}`;
					el.setAttribute('data-astra-ref', ref);

					const tag = String(el.tagName || '').toLowerCase();
					const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag);
					const aria = el.getAttribute('aria-label') || '';
					const placeholder = el.getAttribute('placeholder') || '';
					const titleAttr = el.getAttribute('title') || '';
					const inner = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
					const label = (aria || inner || placeholder || titleAttr || el.getAttribute('name') || '')
						.slice(0, 90);

					const item: {
						ref: string;
						tag: string;
						role: string;
						label: string;
						href?: string;
						value?: string;
						disabled?: boolean;
					} = { ref, tag, role, label };

					if (tag === 'a') {
						const href = el.getAttribute('href');
						if (href) item.href = String(href).slice(0, 120);
					}
					if (tag === 'input' || tag === 'textarea' || tag === 'select') {
						if (el.type === 'password') {
							item.value = el.value ? '••••' : '';
						} else if (el.value) {
							item.value = String(el.value).slice(0, 80);
						}
						if (el.disabled) item.disabled = true;
					}
					elements.push(item);
				}

				const rawText = String(doc.body?.innerText ?? '').replace(/\n{3,}/g, '\n\n').trim();
				const textExcerpt =
					rawText.length > maxText ? `${rawText.slice(0, maxText)}\n… [truncated]` : rawText;

				return { elements, textExcerpt };
			},
			{ maxElements: MAX_ELEMENTS, maxText: MAX_TEXT_EXCERPT },
		);

		return {
			url,
			title,
			viewport,
			elements: data.elements,
			textExcerpt: data.textExcerpt,
		};
	}

	private resolveLocator(page: Page, target: { ref?: string; selector?: string; text?: string }) {
		if (target.ref) {
			const cleanRef = target.ref.replace(/^\[|\]$/g, '');
			return page.locator(`[data-astra-ref="${cleanRef}"]`).first();
		}
		if (target.selector) {
			return page.locator(target.selector).first();
		}
		if (target.text) {
			return page.getByText(target.text, { exact: false }).first();
		}
		throw new Error('Provide one of: ref (e.g. "e3"), selector (CSS), or text.');
	}

	async click(target: { ref?: string; selector?: string; text?: string; x?: number; y?: number }): Promise<BrowserSnapshotResult> {
		const page = await this.ensurePage();
		if (target.x !== undefined && target.y !== undefined) {
			await page.mouse.click(target.x, target.y);
		} else {
			const loc = this.resolveLocator(page, target);
			await loc.click({ timeout: DEFAULT_TIMEOUT_MS });
		}
		await page.waitForTimeout(350);
		return this.snapshot();
	}

	async type(
		target: { ref?: string; selector?: string; text?: string },
		value: string,
		options?: { submit?: boolean; clear?: boolean },
	): Promise<BrowserSnapshotResult> {
		const page = await this.ensurePage();
		const loc = this.resolveLocator(page, target);
		if (options?.clear !== false) {
			await loc.fill(value, { timeout: DEFAULT_TIMEOUT_MS });
		} else {
			await loc.click({ timeout: DEFAULT_TIMEOUT_MS });
			await page.keyboard.type(value);
		}
		if (options?.submit) {
			await page.keyboard.press('Enter');
			await page.waitForTimeout(450);
		} else {
			await page.waitForTimeout(200);
		}
		return this.snapshot();
	}

	async press(key: string): Promise<BrowserSnapshotResult> {
		const page = await this.ensurePage();
		await page.keyboard.press(key);
		await page.waitForTimeout(250);
		return this.snapshot();
	}

	async select(target: { ref?: string; selector?: string }, value: string): Promise<BrowserSnapshotResult> {
		const page = await this.ensurePage();
		const loc = this.resolveLocator(page, target);
		await loc.selectOption(value, { timeout: DEFAULT_TIMEOUT_MS });
		await page.waitForTimeout(200);
		return this.snapshot();
	}

	async scroll(direction: 'up' | 'down' | 'top' | 'bottom', amount = 600): Promise<BrowserSnapshotResult> {
		const page = await this.ensurePage();
		await page.evaluate(
			({ dir, amt }) => {
				const win = globalThis as any;
				if (dir === 'top') win.scrollTo(0, 0);
				else if (dir === 'bottom') win.scrollTo(0, win.document.body.scrollHeight);
				else if (dir === 'up') win.scrollBy(0, -amt);
				else win.scrollBy(0, amt);
			},
			{ dir: direction, amt: amount },
		);
		await page.waitForTimeout(250);
		return this.snapshot();
	}

	async wait(ms: number): Promise<string> {
		const page = await this.ensurePage();
		const clamped = Math.min(Math.max(ms, 100), 15_000);
		await page.waitForTimeout(clamped);
		return `Waited ${clamped}ms on ${page.url()}`;
	}

	async back(): Promise<BrowserSnapshotResult> {
		const page = await this.ensurePage();
		await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
		await page.waitForTimeout(300);
		return this.snapshot();
	}

	async forward(): Promise<BrowserSnapshotResult> {
		const page = await this.ensurePage();
		await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
		await page.waitForTimeout(300);
		return this.snapshot();
	}

	async screenshot(fullPage = false): Promise<BrowserScreenshotResult> {
		const page = await this.ensurePage();
		const buf = await page.screenshot({
			type: 'jpeg',
			quality: 74,
			fullPage,
		});
		const dir = join(homedir(), '.astra', 'screenshots');
		mkdirSync(dir, { recursive: true });
		const savedPath = join(dir, `browser-${Date.now()}.jpg`);
		writeFileSync(savedPath, buf);
		const viewport = page.viewportSize() ?? DEFAULT_VIEWPORT;
		return {
			url: page.url(),
			title: await page.title().catch(() => ''),
			width: viewport.width,
			height: viewport.height,
			base64: buf.toString('base64'),
			mediaType: 'image/jpeg',
			savedPath,
		};
	}

	async tabs(tabAction?: 'list' | 'new' | 'switch' | 'close', index?: number): Promise<string> {
		const page = await this.ensurePage();
		if (!this.context) return 'No browser context active.';
		const action = tabAction ?? 'list';
		if (action === 'new') {
			this.activePage = await this.context.newPage();
			this.activePage.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
			return `Opened new tab (#${this.context.pages().length - 1}).`;
		}
		const pages = this.context.pages().filter((p) => !p.isClosed());
		if (action === 'switch') {
			const target = pages[index ?? 0];
			if (!target) return `Error: tab index ${index ?? 0} out of range (0..${pages.length - 1}).`;
			this.activePage = target;
			await target.bringToFront();
			return `Switched to tab #${index ?? 0}: ${target.url()}`;
		}
		if (action === 'close') {
			const target = index !== undefined ? pages[index] : page;
			if (!target) return 'Error: tab not found.';
			await target.close();
			const remaining = this.context.pages().filter((p) => !p.isClosed());
			this.activePage = remaining[0] ?? null;
			return `Closed tab. ${remaining.length} tab(s) remaining.`;
		}
		const lines = await Promise.all(
			pages.map(async (p, i) => {
				const mark = p === this.activePage ? '*' : ' ';
				const t = await p.title().catch(() => '');
				return `${mark} [${i}] ${t || '(untitled)'} — ${p.url()}`;
			}),
		);
		return lines.length > 0 ? lines.join('\n') : 'No open tabs.';
	}

	async evaluate(expression: string): Promise<string> {
		const page = await this.ensurePage();
		const res = await page.evaluate((code) => {
			// eslint-disable-next-line no-eval
			const value = (0, eval)(code);
			if (value === undefined) return 'undefined';
			try {
				return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
			} catch {
				return String(value);
			}
		}, expression);
		return String(res).slice(0, 6_000);
	}

	async close(): Promise<void> {
		try {
			await this.context?.close();
		} catch {
			// ignore
		}
		try {
			await this.browser?.close();
		} catch {
			// ignore
		}
		this.activePage = null;
		this.context = null;
		this.browser = null;
	}
}

let sharedSession: BrowserSession | null = null;
let cleanupRegistered = false;

export function getSharedBrowserSession(): BrowserSession {
	if (!sharedSession) {
		sharedSession = new BrowserSession();
	}
	if (!cleanupRegistered) {
		cleanupRegistered = true;
		process.once('exit', () => {
			void sharedSession?.close();
		});
	}
	return sharedSession;
}

export async function closeSharedBrowserSession(): Promise<void> {
	if (sharedSession) {
		await sharedSession.close();
	}
}

export function formatSnapshot(snap: BrowserSnapshotResult): string {
	const lines: string[] = [
		`URL: ${snap.url}`,
		`Title: ${snap.title || '(untitled)'} (${snap.viewport.width}x${snap.viewport.height})`,
	];

	if (snap.elements.length > 0) {
		lines.push('', `Interactive elements (${snap.elements.length}):`);
		for (const el of snap.elements) {
			const parts = [`[${el.ref}]`, el.role];
			if (el.label) parts.push(`"${el.label}"`);
			if (el.value) parts.push(`value="${el.value}"`);
			if (el.href) parts.push(`-> ${el.href}`);
			if (el.disabled) parts.push('(disabled)');
			lines.push(`  ${parts.join(' ')}`);
		}
	} else {
		lines.push('', 'Interactive elements: (none found)');
	}

	if (snap.textExcerpt) {
		lines.push('', 'Visible text:', snap.textExcerpt);
	}
	return lines.join('\n');
}
