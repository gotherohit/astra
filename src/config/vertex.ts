import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_VERTEX_LOCATION = 'global';

export const VERTEX_LOCATION_PRESETS = [
	'global',
	'us-central1',
	'us-east5',
	'europe-west4',
	'europe-west1',
	'asia-south1',
	'asia-northeast1',
] as const;

export interface GoogleAdcInfo {
	detected: boolean;
	source: 'env-file' | 'gcloud-adc' | 'none';
	path?: string;
	detectedProject?: string;
	missingEnvPath?: string;
}

export interface VertexSettings {
	project: string | null;
	location: string;
	adc: GoogleAdcInfo;
}

interface AdcMetadataJson {
	project_id?: unknown;
	quota_project_id?: unknown;
}

function readAdcProjectId(filePath: string): string | undefined {
	try {
		const raw = readFileSync(filePath, 'utf-8');
		const parsed = JSON.parse(raw) as AdcMetadataJson;
		if (typeof parsed.quota_project_id === 'string' && parsed.quota_project_id.trim() !== '') {
			return parsed.quota_project_id.trim();
		}
		if (typeof parsed.project_id === 'string' && parsed.project_id.trim() !== '') {
			return parsed.project_id.trim();
		}
	} catch {
		// Unreadable or non-JSON file — ignore gracefully
	}
	return undefined;
}

export function getDefaultGcloudAdcPath(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	home: string = homedir(),
): string {
	if (platform === 'win32') {
		const appData = env['APPDATA'] && env['APPDATA'].trim() !== ''
			? env['APPDATA'].trim()
			: join(home, 'AppData', 'Roaming');
		return join(appData, 'gcloud', 'application_default_credentials.json');
	}
	return join(home, '.config', 'gcloud', 'application_default_credentials.json');
}

/**
 * Inspects local Google Application Default Credentials (ADC) without making
 * network requests or reading secret key material.
 */
export function inspectGoogleAdc(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	home: string = homedir(),
): GoogleAdcInfo {
	const envCreds = env['GOOGLE_APPLICATION_CREDENTIALS']?.trim();
	if (envCreds) {
		if (existsSync(envCreds)) {
			return {
				detected: true,
				source: 'env-file',
				path: envCreds,
				detectedProject: readAdcProjectId(envCreds),
			};
		}
		return {
			detected: false,
			source: 'none',
			missingEnvPath: envCreds,
		};
	}

	const gcloudPath = getDefaultGcloudAdcPath(env, platform, home);
	if (existsSync(gcloudPath)) {
		return {
			detected: true,
			source: 'gcloud-adc',
			path: gcloudPath,
			detectedProject: readAdcProjectId(gcloudPath),
		};
	}

	return { detected: false, source: 'none' };
}

export function isValidVertexLocation(location: string): boolean {
	return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(location.trim());
}

/**
 * Resolves GCP project and location for Google Vertex AI using:
 *   1. Saved provider config (`extraAuthConfig.project` / `extraAuthConfig.location`)
 *   2. Standard GCP environment variables (`GOOGLE_VERTEX_*`, `GOOGLE_CLOUD_*`, `GCLOUD_PROJECT`)
 *   3. Local ADC metadata (`quota_project_id` / `project_id`) and default location (`global`)
 */
export function resolveVertexSettings(
	extraAuthConfig?: Record<string, unknown>,
	env: NodeJS.ProcessEnv = process.env,
	adcOverride?: GoogleAdcInfo,
): VertexSettings {
	const adc = adcOverride ?? inspectGoogleAdc(env);

	const savedProject =
		typeof extraAuthConfig?.['project'] === 'string'
			? extraAuthConfig['project'].trim()
			: '';
	const envProject =
		env['GOOGLE_VERTEX_PROJECT']?.trim() ||
		env['GOOGLE_CLOUD_PROJECT']?.trim() ||
		env['GCLOUD_PROJECT']?.trim() ||
		'';
	const project = savedProject || envProject || adc.detectedProject || null;

	const savedLocation =
		typeof extraAuthConfig?.['location'] === 'string'
			? extraAuthConfig['location'].trim()
			: '';
	const envLocation =
		env['GOOGLE_VERTEX_LOCATION']?.trim() ||
		env['GOOGLE_CLOUD_LOCATION']?.trim() ||
		'';
	const location = savedLocation || envLocation || DEFAULT_VERTEX_LOCATION;

	return { project, location, adc };
}
