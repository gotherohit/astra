import { describe, test, expect, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	DEFAULT_VERTEX_LOCATION,
	getDefaultGcloudAdcPath,
	inspectGoogleAdc,
	isValidVertexLocation,
	resolveVertexSettings,
} from './vertex.js';

const TMP_ROOT = join(tmpdir(), `astra-vertex-test-${process.pid}`);

afterEach(() => {
	if (existsSync(TMP_ROOT)) {
		rmSync(TMP_ROOT, { recursive: true, force: true });
	}
});

describe('vertex ADC & settings resolution', () => {
	test('detects GOOGLE_APPLICATION_CREDENTIALS file and reads project_id', () => {
		mkdirSync(TMP_ROOT, { recursive: true });
		const saPath = join(TMP_ROOT, 'sa.json');
		writeFileSync(
			saPath,
			JSON.stringify({ type: 'service_account', project_id: 'my-sa-project' }),
			'utf-8',
		);

		const adc = inspectGoogleAdc({ GOOGLE_APPLICATION_CREDENTIALS: saPath }, 'linux', TMP_ROOT);
		expect(adc.detected).toBe(true);
		expect(adc.source).toBe('env-file');
		expect(adc.path).toBe(saPath);
		expect(adc.detectedProject).toBe('my-sa-project');
	});

	test('reports missing GOOGLE_APPLICATION_CREDENTIALS file cleanly', () => {
		const missing = join(TMP_ROOT, 'does-not-exist.json');
		const adc = inspectGoogleAdc({ GOOGLE_APPLICATION_CREDENTIALS: missing }, 'linux', TMP_ROOT);
		expect(adc.detected).toBe(false);
		expect(adc.missingEnvPath).toBe(missing);
	});

	test('detects default gcloud ADC file and reads quota_project_id on Windows and POSIX', () => {
		const winAppData = join(TMP_ROOT, 'AppData', 'Roaming');
		const winAdc = getDefaultGcloudAdcPath({ APPDATA: winAppData }, 'win32', TMP_ROOT);
		mkdirSync(join(winAppData, 'gcloud'), { recursive: true });
		writeFileSync(
			winAdc,
			JSON.stringify({ type: 'authorized_user', quota_project_id: 'win-quota-proj' }),
			'utf-8',
		);

		const detectedWin = inspectGoogleAdc({ APPDATA: winAppData }, 'win32', TMP_ROOT);
		expect(detectedWin.detected).toBe(true);
		expect(detectedWin.source).toBe('gcloud-adc');
		expect(detectedWin.detectedProject).toBe('win-quota-proj');

		const posixHome = join(TMP_ROOT, 'home');
		const posixAdc = getDefaultGcloudAdcPath({}, 'linux', posixHome);
		mkdirSync(join(posixHome, '.config', 'gcloud'), { recursive: true });
		writeFileSync(
			posixAdc,
			JSON.stringify({ type: 'authorized_user', quota_project_id: 'posix-proj' }),
			'utf-8',
		);

		const detectedPosix = inspectGoogleAdc({}, 'linux', posixHome);
		expect(detectedPosix.detected).toBe(true);
		expect(detectedPosix.source).toBe('gcloud-adc');
		expect(detectedPosix.detectedProject).toBe('posix-proj');
	});

	test('resolves project and location with config > env > ADC > default precedence', () => {
		const adcMock = {
			detected: true,
			source: 'gcloud-adc' as const,
			detectedProject: 'adc-proj',
		};

		// Fallback to ADC project + default global location
		const fromAdc = resolveVertexSettings({}, {}, adcMock);
		expect(fromAdc.project).toBe('adc-proj');
		expect(fromAdc.location).toBe(DEFAULT_VERTEX_LOCATION);

		// Env overrides ADC
		const fromEnv = resolveVertexSettings(
			{},
			{ GOOGLE_CLOUD_PROJECT: 'env-proj', GOOGLE_VERTEX_LOCATION: 'us-central1' },
			adcMock,
		);
		expect(fromEnv.project).toBe('env-proj');
		expect(fromEnv.location).toBe('us-central1');

		// Saved config overrides env
		const fromConfig = resolveVertexSettings(
			{ project: 'saved-proj', location: 'asia-south1' },
			{ GOOGLE_VERTEX_PROJECT: 'env-proj', GOOGLE_VERTEX_LOCATION: 'us-central1' },
			adcMock,
		);
		expect(fromConfig.project).toBe('saved-proj');
		expect(fromConfig.location).toBe('asia-south1');
	});

	test('validates Vertex location labels strictly', () => {
		expect(isValidVertexLocation('global')).toBe(true);
		expect(isValidVertexLocation('us-central1')).toBe(true);
		expect(isValidVertexLocation('asia-south1')).toBe(true);
		expect(isValidVertexLocation('')).toBe(false);
		expect(isValidVertexLocation('us-central1/evil')).toBe(false);
		expect(isValidVertexLocation('https://example.com')).toBe(false);
	});
});
