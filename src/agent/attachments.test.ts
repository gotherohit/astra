import { describe, test, expect } from 'vitest';
import { classifyAttachment, parseUploadedAttachment } from './attachments.js';

// Minimal valid 1x1 PNG header bytes
const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const PDF_BYTES = new Uint8Array(Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF', 'utf-8'));

describe('multimodal attachment classifier', () => {
	test('classifies images (PNG/JPG/WEBP/GIF) as binary image parts', () => {
		const res = classifyAttachment('chart.png', PNG_HEADER);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.attachment.kind).toBe('image');
		expect(res.attachment.mediaType).toBe('image/png');
		expect(res.attachment.data).toBeInstanceOf(Uint8Array);
		expect(res.attachment.text).toBeUndefined();
	});

	test('classifies PDFs as binary file parts', () => {
		const res = classifyAttachment('report.pdf', PDF_BYTES);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.attachment.kind).toBe('pdf');
		expect(res.attachment.mediaType).toBe('application/pdf');
		expect(res.attachment.data).toBeInstanceOf(Uint8Array);
	});

	test('classifies CSV, Python, Markdown, and plain text as UTF-8 text attachments', () => {
		const csv = classifyAttachment('sales.csv', Buffer.from('month,rev\nJan,120\n', 'utf-8'));
		expect(csv.ok).toBe(true);
		if (csv.ok) {
			expect(csv.attachment.kind).toBe('text');
			expect(csv.attachment.mediaType).toBe('text/csv');
			expect(csv.attachment.text).toContain('month,rev');
		}

		const py = classifyAttachment('train.py', Buffer.from('print("hello")\n', 'utf-8'));
		expect(py.ok).toBe(true);
		if (py.ok) {
			expect(py.attachment.kind).toBe('text');
			expect(py.attachment.mediaType).toBe('text/x-python');
		}

		const md = classifyAttachment('notes.md', Buffer.from('# Notes\nHello\n', 'utf-8'));
		expect(md.ok).toBe(true);
		if (md.ok) {
			expect(md.attachment.kind).toBe('text');
			expect(md.attachment.mediaType).toBe('text/markdown');
		}
	});

	test('rejects unsupported binary files cleanly instead of garbling UTF-8', () => {
		const zipRes = classifyAttachment('archive.zip', new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]));
		expect(zipRes.ok).toBe(false);

		const unknownBin = classifyAttachment('blob.dat', new Uint8Array([0x01, 0x00, 0x02, 0x00, 0xff]));
		expect(unknownBin.ok).toBe(false);
	});

	test('parseUploadedAttachment decodes base64 data URLs and sanitizes filenames', () => {
		const b64 = Buffer.from(PNG_HEADER).toString('base64');
		const res = parseUploadedAttachment({
			name: 'C:\\Users\\demo\\Desktop\\screen.png',
			base64: `data:image/png;base64,${b64}`,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.attachment.name).toBe('screen.png');
		expect(res.attachment.kind).toBe('image');
		expect(res.attachment.mediaType).toBe('image/png');
	});

	test('formats Jupyter .ipynb notebooks cleanly and strips embedded base64 image outputs', () => {
		const nb = JSON.stringify({
			cells: [
				{ cell_type: 'markdown', source: ['# ML Practice\n', 'Train linear regression'] },
				{
					cell_type: 'code',
					source: ['import numpy as np\n', 'print(42)\n'],
					outputs: [
						{ output_type: 'stream', text: ['42\n'] },
						{ output_type: 'display_data', data: { 'image/png': 'A'.repeat(50_000) } },
					],
				},
			],
		});
		const res = classifyAttachment('ML_Practice.ipynb', Buffer.from(nb, 'utf-8'));
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.attachment.kind).toBe('text');
		expect(res.attachment.text).toContain('# Jupyter Notebook (2 cells)');
		expect(res.attachment.text).toContain('Train linear regression');
		expect(res.attachment.text).toContain('print(42)');
		expect(res.attachment.text).toContain('[embedded image output omitted]');
		expect(res.attachment.text).not.toContain('A'.repeat(1000));
	});
});
