import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../platform/hud-settings.js";
import { buddyDir } from "./assistant.js";

export type BuddyApiProvider = "gemini" | "elevenlabs";

export interface BuddyApiProviderStatus {
	readonly provider: BuddyApiProvider;
	readonly connected: boolean;
	readonly maskedKey?: string;
	readonly keyHash?: string;
	readonly verifiedAt?: string;
	readonly updatedAt?: string;
	readonly source?: "saved" | "env";
	readonly lastError?: string;
}

const SECRETS_FILE = "secrets.json";
const PROVIDERS_FILE = "api-providers.json";

export function maskApiKey(raw: string): string {
	const clean = raw.trim();
	if (clean.length === 0) return "";
	if (clean.length <= 8) return "••••••••";
	return `${clean.slice(0, 4)}••••••${clean.slice(-4)}`;
}

export function hashApiKey(raw: string): string {
	const clean = raw.trim();
	if (clean.length === 0) return "";
	const hex = createHash("sha256").update(clean, "utf8").digest("hex").slice(0, 12);
	return `sha256:${hex}`;
}

function readJsonMap(path: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {}
	return {};
}

export function getBuddyApiKey(stateDir: string, provider: BuddyApiProvider): string | undefined {
	const secrets = readJsonMap(join(buddyDir(stateDir), SECRETS_FILE));
	const stored = secrets[provider];
	if (typeof stored === "string" && stored.trim().length > 0) return stored.trim();
	const envKey = provider === "gemini" ? process.env["GEMINI_API_KEY"] : process.env["ELEVENLABS_API_KEY"];
	return envKey !== undefined && envKey.trim().length > 0 ? envKey.trim() : undefined;
}

export function readBuddyApiProviderStatus(stateDir: string, provider: BuddyApiProvider): BuddyApiProviderStatus {
	const all = readJsonMap(join(buddyDir(stateDir), PROVIDERS_FILE));
	const rec = all[provider];
	if (typeof rec === "object" && rec !== null && !Array.isArray(rec)) {
		const map = rec as Record<string, unknown>;
		const connected = map["connected"] === true && getBuddyApiKey(stateDir, provider) !== undefined;
		return {
			provider,
			connected,
			...(typeof map["maskedKey"] === "string" ? { maskedKey: map["maskedKey"] } : {}),
			...(typeof map["keyHash"] === "string" ? { keyHash: map["keyHash"] } : {}),
			...(typeof map["verifiedAt"] === "string" ? { verifiedAt: map["verifiedAt"] } : {}),
			...(typeof map["updatedAt"] === "string" ? { updatedAt: map["updatedAt"] } : {}),
			...(typeof map["lastError"] === "string" ? { lastError: map["lastError"] } : {}),
			source: "saved",
		};
	}
	const envKey = getBuddyApiKey(stateDir, provider);
	if (envKey !== undefined) {
		return {
			provider,
			connected: true,
			maskedKey: maskApiKey(envKey),
			keyHash: hashApiKey(envKey),
			source: "env",
		};
	}
	return { provider, connected: false };
}

export function saveBuddyApiKey(
	stateDir: string,
	provider: BuddyApiProvider,
	rawKey: string,
	options: { readonly connected?: boolean; readonly lastError?: string; readonly now?: () => Date } = {},
): BuddyApiProviderStatus {
	const clean = rawKey.trim();
	const dir = buddyDir(stateDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const secretsPath = join(dir, SECRETS_FILE);
	const providersPath = join(dir, PROVIDERS_FILE);
	const secrets = readJsonMap(secretsPath);
	const providers = readJsonMap(providersPath);
	if (clean.length === 0) {
		delete secrets[provider];
		delete providers[provider];
		writeFileAtomic(secretsPath, `${JSON.stringify(secrets, null, "\t")}\n`);
		writeFileAtomic(providersPath, `${JSON.stringify(providers, null, "\t")}\n`);
		return { provider, connected: false };
	}
	const iso = (options.now?.() ?? new Date()).toISOString();
	const connected = options.connected ?? true;
	const maskedKey = maskApiKey(clean);
	const keyHash = hashApiKey(clean);
	secrets[provider] = clean;
	providers[provider] = {
		connected,
		maskedKey,
		keyHash,
		updatedAt: iso,
		...(connected ? { verifiedAt: iso } : {}),
		...(options.lastError !== undefined ? { lastError: options.lastError } : {}),
	};
	writeFileAtomic(secretsPath, `${JSON.stringify(secrets, null, "\t")}\n`);
	writeFileAtomic(providersPath, `${JSON.stringify(providers, null, "\t")}\n`);
	return readBuddyApiProviderStatus(stateDir, provider);
}

export function removeBuddyApiKey(stateDir: string, provider: BuddyApiProvider): BuddyApiProviderStatus {
	return saveBuddyApiKey(stateDir, provider, "");
}

export async function verifyBuddyApiKeyLive(
	provider: BuddyApiProvider,
	rawKey: string,
	fetchImpl: typeof fetch = fetch,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
	const clean = rawKey.trim();
	if (clean.length === 0) return { ok: false, error: "API key is empty" };
	try {
		const res =
			provider === "gemini"
				? await fetchImpl("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
						method: "GET",
						headers: { "x-goog-api-key": clean },
					})
				: await fetchImpl("https://api.elevenlabs.io/v1/user", {
						method: "GET",
						headers: { "xi-api-key": clean },
					});
		if (res.ok) return { ok: true };
		if (res.status === 401 || res.status === 403) return { ok: false, error: "Invalid API key (unauthorized)" };
		return { ok: false, error: `Verification failed (HTTP ${res.status})` };
	} catch (error: unknown) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
