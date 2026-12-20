/* Adapted from minpeter/agent-iphone v0.2.0 agent-iphone-core/src/control_lock.rs (MIT License). */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveStateDir } from "../platform/stop-switch.js";

export const DEFAULT_PHONE_LOCK_TTL_SECONDS = 300;
export const MAX_PHONE_LOCK_TTL_SECONDS = 3600;

interface StoredPhoneLease {
	readonly ownerKeyHash: string;
	readonly owner: string;
	readonly reason: string;
	readonly expiresAt: number;
}

export interface PublicPhoneLease {
	readonly owner: string;
	readonly reason: string;
	readonly expiresAt: number;
	readonly mine: boolean;
}

export interface PhoneControlLockResult {
	readonly ok: boolean;
	readonly controlLock: PublicPhoneLease | null;
	readonly error?: string;
}

export interface PhoneControlLockOptions {
	readonly leasePath?: string;
	readonly now?: () => number;
}

function hashSessionKey(sessionKey: string): string {
	return createHash("sha256").update(sessionKey, "utf8").digest("hex");
}

function clampTtl(ttlSeconds: number | undefined): number {
	const raw = ttlSeconds ?? DEFAULT_PHONE_LOCK_TTL_SECONDS;
	if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_PHONE_LOCK_TTL_SECONDS;
	return Math.min(MAX_PHONE_LOCK_TTL_SECONDS, Math.max(1, Math.round(raw)));
}

export class PhoneControlLock {
	readonly leasePath: string;
	private readonly now: () => number;

	constructor(options: PhoneControlLockOptions = {}) {
		this.leasePath = options.leasePath ?? join(resolveStateDir(), "phone-control", "lease.json");
		this.now = options.now ?? (() => Date.now() / 1000);
	}

	private readActiveLease(): StoredPhoneLease | null {
		let raw: string;
		try {
			raw = readFileSync(this.leasePath, "utf8");
		} catch {
			return null;
		}
		try {
			const parsed = JSON.parse(raw) as Partial<StoredPhoneLease>;
			if (
				typeof parsed.ownerKeyHash !== "string" ||
				typeof parsed.owner !== "string" ||
				typeof parsed.reason !== "string" ||
				typeof parsed.expiresAt !== "number"
			) {
				return null;
			}
			if (parsed.expiresAt <= this.now()) {
				return null;
			}
			return {
				ownerKeyHash: parsed.ownerKeyHash,
				owner: parsed.owner,
				reason: parsed.reason,
				expiresAt: parsed.expiresAt,
			};
		} catch {
			return null;
		}
	}

	private writeLease(lease: StoredPhoneLease): void {
		mkdirSync(dirname(this.leasePath), { recursive: true });
		const tempPath = `${this.leasePath}.${String(process.pid)}.${String(Math.random()).slice(2)}.tmp`;
		writeFileSync(tempPath, JSON.stringify(lease, null, 2), { encoding: "utf8", mode: 0o600 });
		renameSync(tempPath, this.leasePath);
	}

	private removeLeaseFile(): void {
		try {
			unlinkSync(this.leasePath);
		} catch {}
	}

	private toPublic(lease: StoredPhoneLease | null, sessionKey?: string): PublicPhoneLease | null {
		if (lease === null) return null;
		const mine =
			sessionKey !== undefined && sessionKey.length > 0 && hashSessionKey(sessionKey) === lease.ownerKeyHash;
		return {
			owner: lease.owner,
			reason: lease.reason,
			expiresAt: lease.expiresAt,
			mine,
		};
	}

	status(sessionKey?: string): PhoneControlLockResult {
		const active = this.readActiveLease();
		return { ok: true, controlLock: this.toPublic(active, sessionKey) };
	}

	acquire(params: {
		readonly sessionKey: string;
		readonly owner?: string;
		readonly reason?: string;
		readonly ttlSeconds?: number;
	}): PhoneControlLockResult {
		if (params.sessionKey.trim().length === 0) {
			return { ok: false, controlLock: this.toPublic(this.readActiveLease()), error: "sessionKey is required" };
		}
		const keyHash = hashSessionKey(params.sessionKey);
		const existing = this.readActiveLease();
		if (existing !== null && existing.ownerKeyHash !== keyHash) {
			return {
				ok: false,
				controlLock: this.toPublic(existing, params.sessionKey),
				error: `Device control lock is currently held by "${existing.owner}" until ${new Date(existing.expiresAt * 1000).toISOString()}`,
			};
		}
		const lease: StoredPhoneLease = {
			ownerKeyHash: keyHash,
			owner: params.owner?.trim() || "opencua",
			reason: params.reason?.trim() || "phone automation",
			expiresAt: this.now() + clampTtl(params.ttlSeconds),
		};
		this.writeLease(lease);
		return { ok: true, controlLock: this.toPublic(lease, params.sessionKey) };
	}

	renew(params: { readonly sessionKey: string; readonly ttlSeconds?: number }): PhoneControlLockResult {
		const existing = this.readActiveLease();
		if (existing === null) {
			return { ok: false, controlLock: null, error: "No active control lock to renew" };
		}
		const keyHash = hashSessionKey(params.sessionKey);
		if (existing.ownerKeyHash !== keyHash) {
			return {
				ok: false,
				controlLock: this.toPublic(existing, params.sessionKey),
				error: `Cannot renew lock owned by "${existing.owner}"`,
			};
		}
		const updated: StoredPhoneLease = {
			...existing,
			expiresAt: this.now() + clampTtl(params.ttlSeconds),
		};
		this.writeLease(updated);
		return { ok: true, controlLock: this.toPublic(updated, params.sessionKey) };
	}

	release(sessionKey: string, force = false): PhoneControlLockResult {
		const existing = this.readActiveLease();
		if (existing === null) {
			this.removeLeaseFile();
			return { ok: true, controlLock: null };
		}
		if (!force && hashSessionKey(sessionKey) !== existing.ownerKeyHash) {
			return {
				ok: false,
				controlLock: this.toPublic(existing, sessionKey),
				error: `Cannot release lock owned by "${existing.owner}"`,
			};
		}
		this.removeLeaseFile();
		return { ok: true, controlLock: null };
	}
}
