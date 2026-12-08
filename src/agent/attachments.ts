import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import type { Attachment, AttachmentSummary } from './types.js';

export const MAX_ATTACHMENTS_PER_TURN = 8;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB
export const MAX_PDF_BYTES = 12 * 1024 * 1024; // 12 MB
export const MAX_NOTEBOOK_BYTES = 20 * 1024 * 1024; // 20 MB raw .ipynb (embedded plots stripped cleanly)
export const MAX_TEXT_RAW_BYTES = 2 * 1024 * 1024; // 2 MB raw read cap
export const MAX_TEXT_CHARS = 24_000;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.gif': 'image/gif',
};

const TEXT_MIME_BY_EXT: Record<string, string> = {
	'.txt': 'text/plain',
	'.md': 'text/markdown',
	'.markdown': 'text/markdown',
	'.csv': 'text/csv',
	'.tsv': 'text/tab-separated-values',
	'.json': 'application/json',
	'.jsonl': 'application/x-ndjson',
	'.yaml': 'application/yaml',
	'.yml': 'application/yaml',
	'.toml': 'application/toml',
	'.xml': 'application/xml',
	'.svg': 'image/svg+xml',
	'.html': 'text/html',
	'.htm': 'text/html',
	'.css': 'text/css',
	'.scss': 'text/x-scss',
	'.js': 'text/javascript',
	'.mjs': 'text/javascript',
	'.cjs': 'text/javascript',
	'.jsx': 'text/javascript',
	'.ts': 'text/typescript',
	'.mts': 'text/typescript',
	'.tsx': 'text/typescript',
	'.py': 'text/x-python',
	'.ipynb': 'application/json',
	'.rb': 'text/x-ruby',
	'.go': 'text/x-go',
	'.rs': 'text/x-rust',
	'.java': 'text/x-java',
	'.kt': 'text/x-kotlin',
	'.c': 'text/x-c',
	'.h': 'text/x-c',
	'.cpp': 'text/x-c++',
	'.hpp': 'text/x-c++',
	'.cs': 'text/x-csharp',
	'.php': 'text/x-php',
	'.sh': 'text/x-shellscript',
	'.bash': 'text/x-shellscript',
	'.zsh': 'text/x-shellscript',
	'.ps1': 'text/x-powershell',
	'.sql': 'application/sql',
	'.graphql': 'application/graphql',
	'.gql': 'application/graphql',
	'.r': 'text/x-r',
	'.log': 'text/plain',
	'.ini': 'text/plain',
	'.cfg': 'text/plain',
	'.conf': 'text/plain',
	'.env': 'text/plain',
	'.dockerfile': 'text/plain',
	'.tf': 'text/plain',
	'.proto': 'text/plain',
	'.prisma': 'text/plain',
};

const KNOWN_BINARY_EXTS = new Set([
	'.exe',
	'.dll',
	'.so',
	'.dylib',
	'.bin',
	'.zip',
	'.tar',
	'.gz',
	'.7z',
	'.rar',
	'.mp3',
	'.wav',
	'.ogg',
	'.flac',
	'.mp4',
	'.mov',
	'.avi',
	'.mkv',
	'.webm',
	'.woff',
	'.woff2',
	'.ttf',
	'.otf',
	'.ico',
	'.bmp',
	'.tiff',
	'.psd',
	'.doc',
	'.docx',
	'.xls',
	'.xlsx',
	'.ppt',
	'.pptx',
	'.sqlite',
	'.db',
	'.wasm',
	'.pyc',
	'.class',
]);

export type AttachmentResult =
	| { ok: true; attachment: Attachment }
	| { ok: false; reason: string };

function hasBinaryBytes(buf: Uint8Array): boolean {
	const sampleLen = Math.min(buf.length, 8192);
	let suspicious = 0;
	for (let i = 0; i < sampleLen; i++) {
		const b = buf[i]!;
		if (b === 0) return true;
		// Control characters outside tab (9), LF (10), VT (11), FF (12), CR (13)
		if (b < 9 || (b > 13 && b < 32)) {
			suspicious++;
		}
	}
	return sampleLen > 0 && suspicious / sampleLen > 0.12;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function clipText(raw: string, maxChars: number = MAX_TEXT_CHARS): string {
	if (raw.length <= maxChars) return raw;
	return `${raw.slice(0, maxChars)}\n… [truncated from ${raw.length.toLocaleString()} chars]`;
}

/**
 * Extracts readable Markdown/code cells and concise text outputs from a Jupyter `.ipynb`
 * notebook while stripping giant base64 image payloads so models can inspect whole notebooks
 * cleanly without wasting tokens or shelling out to Python.
 */
function formatJupyterNotebook(rawJson: string): string | null {
	try {
		const parsed = JSON.parse(rawJson) as {
			cells?: Array<{
				cell_type?: string;
				source?: string | string[];
				outputs?: Array<{
					output_type?: string;
					text?: string | string[];
					ename?: string;
					evalue?: string;
					data?: Record<string, string | string[]>;
				}>;
			}>;
		};
		if (!Array.isArray(parsed.cells)) return null;

		const joinLines = (v: string | string[] | undefined): string =>
			Array.isArray(v) ? v.join('') : typeof v === 'string' ? v : '';

		const parts: string[] = [`# Jupyter Notebook (${parsed.cells.length} cells)`];
		for (let i = 0; i < parsed.cells.length; i++) {
			const cell = parsed.cells[i];
			if (!cell) continue;
			const kind = cell.cell_type ?? 'code';
			const src = joinLines(cell.source).trimEnd();
			parts.push(`\n## Cell ${i + 1} [${kind}]\n${src}`);

			if (Array.isArray(cell.outputs) && cell.outputs.length > 0) {
				const outLines: string[] = [];
				for (const out of cell.outputs) {
					if (out.output_type === 'stream') {
						const t = joinLines(out.text).trim();
						if (t) outLines.push(t.slice(0, 600));
					} else if (out.output_type === 'error') {
						outLines.push(`Error: ${out.ename ?? 'Error'}: ${out.evalue ?? ''}`);
					} else if (out.data) {
						if (out.data['text/plain']) {
							const t = joinLines(out.data['text/plain']).trim();
							if (t) outLines.push(t.slice(0, 600));
						} else if (out.data['image/png'] || out.data['image/jpeg']) {
							outLines.push('[embedded image output omitted]');
						}
					}
				}
				if (outLines.length > 0) {
					parts.push(`Output:\n${outLines.join('\n')}`);
				}
			}
		}
		return parts.join('\n');
	} catch {
		return null;
	}
}

function detectImageMimeFromMagic(buf: Uint8Array): string | null {
	if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
		return 'image/png';
	}
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return 'image/jpeg';
	}
	if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
		return 'image/gif';
	}
	if (
		buf.length >= 12 &&
		buf[0] === 0x52 &&
		buf[1] === 0x49 &&
		buf[2] === 0x46 &&
		buf[3] === 0x46 &&
		buf[8] === 0x57 &&
		buf[9] === 0x45 &&
		buf[10] === 0x42 &&
		buf[11] === 0x50
	) {
		return 'image/webp';
	}
	return null;
}

function isPdfMagic(buf: Uint8Array): boolean {
	return (
		buf.length >= 5 &&
		buf[0] === 0x25 &&
		buf[1] === 0x50 &&
		buf[2] === 0x44 &&
		buf[3] === 0x46 &&
		buf[4] === 0x2d
	);
}

/**
 * Classifies raw bytes into an Image, PDF, or UTF-8 Text attachment,
 * validating size limits and rejecting unsupported binary formats cleanly.
 */
export function classifyAttachment(
	displayName: string,
	bytes: Uint8Array,
	explicitMediaType?: string,
): AttachmentResult {
	const cleanName = displayName.trim() || 'attachment';
	const ext = extname(cleanName).toLowerCase();
	const normalizedMime = (explicitMediaType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
	const sizeBytes = bytes.byteLength;

	// 1. Images (PNG, JPEG, WEBP, GIF)
	const imageMime =
		IMAGE_MIME_BY_EXT[ext] ??
		(normalizedMime === 'image/png' ||
		normalizedMime === 'image/jpeg' ||
		normalizedMime === 'image/webp' ||
		normalizedMime === 'image/gif'
			? normalizedMime
			: detectImageMimeFromMagic(bytes));

	if (imageMime) {
		if (sizeBytes === 0) {
			return { ok: false, reason: 'empty image file' };
		}
		if (sizeBytes > MAX_IMAGE_BYTES) {
			return {
				ok: false,
				reason: `image too large (${formatBytes(sizeBytes)}, max ${formatBytes(MAX_IMAGE_BYTES)})`,
			};
		}
		return {
			ok: true,
			attachment: {
				name: cleanName,
				kind: 'image',
				mediaType: imageMime,
				data: bytes,
				sizeBytes,
			},
		};
	}

	// 2. PDF documents
	if (ext === '.pdf' || normalizedMime === 'application/pdf' || isPdfMagic(bytes)) {
		if (sizeBytes === 0) {
			return { ok: false, reason: 'empty PDF file' };
		}
		if (sizeBytes > MAX_PDF_BYTES) {
			return {
				ok: false,
				reason: `PDF too large (${formatBytes(sizeBytes)}, max ${formatBytes(MAX_PDF_BYTES)})`,
			};
		}
		return {
			ok: true,
			attachment: {
				name: cleanName,
				kind: 'pdf',
				mediaType: 'application/pdf',
				data: bytes,
				sizeBytes,
			},
		};
	}

	// 3. Reject known binary formats before decoding text
	if (KNOWN_BINARY_EXTS.has(ext)) {
		return {
			ok: false,
			reason: `unsupported binary format (${ext}) — attach images, PDFs, or text/code/CSV/MD files`,
		};
	}

	// 4. Jupyter notebooks (.ipynb) — extract clean cells & strip giant base64 plot blobs
	if (ext === '.ipynb') {
		if (sizeBytes > MAX_NOTEBOOK_BYTES) {
			return {
				ok: false,
				reason: `notebook too large (${formatBytes(sizeBytes)}, max ${formatBytes(MAX_NOTEBOOK_BYTES)})`,
			};
		}
		const decoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf-8');
		const formatted = formatJupyterNotebook(decoded) ?? decoded;
		return {
			ok: true,
			attachment: {
				name: cleanName,
				kind: 'text',
				mediaType: 'application/x-ipynb+json',
				text: clipText(formatted),
				sizeBytes,
			},
		};
	}

	// 5. UTF-8 text / code / CSV / Markdown / JSON / YAML / SVG / logs
	if (sizeBytes > MAX_TEXT_RAW_BYTES) {
		return {
			ok: false,
			reason: `text file too large (${formatBytes(sizeBytes)}, max ${formatBytes(MAX_TEXT_RAW_BYTES)})`,
		};
	}
	if (hasBinaryBytes(bytes)) {
		return {
			ok: false,
			reason: 'unsupported binary file — attach images (PNG/JPG/WEBP/GIF), PDFs, or text/code/CSV/MD files',
		};
	}

	const decoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf-8');
	const mediaType =
		TEXT_MIME_BY_EXT[ext] ??
		(normalizedMime.startsWith('text/') || normalizedMime === 'application/json'
			? normalizedMime
			: 'text/plain');

	return {
		ok: true,
		attachment: {
			name: cleanName,
			kind: 'text',
			mediaType,
			text: clipText(decoded),
			sizeBytes,
		},
	};
}

/**
 * Reads a file from disk and classifies it as an image, PDF, or UTF-8 text attachment.
 */
export function loadAttachmentFromPath(absPath: string, displayName?: string): AttachmentResult {
	const label = displayName ?? basename(absPath);
	try {
		const st = statSync(absPath);
		if (!st.isFile()) {
			return { ok: false, reason: 'not a file' };
		}
		const ext = extname(label).toLowerCase();
		const maxAllowed =
			ext === '.pdf'
				? MAX_PDF_BYTES
				: ext === '.ipynb'
					? MAX_NOTEBOOK_BYTES
					: IMAGE_MIME_BY_EXT[ext]
						? MAX_IMAGE_BYTES
						: MAX_TEXT_RAW_BYTES;
		if (st.size > maxAllowed) {
			return {
				ok: false,
				reason: `file too large (${formatBytes(st.size)}, max ${formatBytes(maxAllowed)})`,
			};
		}
		const buf = readFileSync(absPath);
		return classifyAttachment(label, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
	} catch (err) {
		return { ok: false, reason: err instanceof Error ? err.message : 'could not read file' };
	}
}

export interface RawUploadedAttachment {
	name?: unknown;
	mediaType?: unknown;
	base64?: unknown;
	text?: unknown;
}

/**
 * Validates and decodes an attachment uploaded from the Web Studio UI (`POST /api/chat`).
 */
export function parseUploadedAttachment(raw: RawUploadedAttachment): AttachmentResult {
	const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
	// Strip any path separators so uploaded names are clean display filenames
	const safeName = basename(rawName.replace(/\\/g, '/')) || 'attachment';
	const explicitMime = typeof raw.mediaType === 'string' ? raw.mediaType.trim() : undefined;

	if (typeof raw.base64 === 'string' && raw.base64.trim() !== '') {
		// Accept either raw base64 or a data URL ("data:image/png;base64,...")
		let payload = raw.base64.trim();
		let dataUrlMime: string | undefined;
		const dataUrlMatch = /^data:([^;,]+);base64,(.+)$/s.exec(payload);
		if (dataUrlMatch) {
			dataUrlMime = dataUrlMatch[1];
			payload = dataUrlMatch[2] ?? '';
		}
		// Reject absurdly large base64 strings before decoding
		if (payload.length > Math.ceil(MAX_PDF_BYTES * 1.45)) {
			return { ok: false, reason: 'uploaded file exceeds size limit' };
		}
		const buf = Buffer.from(payload, 'base64');
		return classifyAttachment(
			safeName,
			new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
			explicitMime || dataUrlMime,
		);
	}

	if (typeof raw.text === 'string') {
		const buf = Buffer.from(raw.text, 'utf-8');
		return classifyAttachment(
			safeName,
			new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
			explicitMime || 'text/plain',
		);
	}

	return { ok: false, reason: 'attachment missing file data' };
}

export function toAttachmentSummary(att: Attachment): AttachmentSummary {
	return {
		name: att.name,
		kind: att.kind,
		mediaType: att.mediaType,
		sizeBytes: att.sizeBytes,
	};
}
