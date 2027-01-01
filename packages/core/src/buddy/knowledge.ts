import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { KnowledgeStore } from "../knowledge/store.js";
import { writeFileAtomic } from "../platform/hud-settings.js";
import { buddyDir } from "./assistant.js";

export interface BuddySkill {
	readonly name: string;
	readonly instructions: string;
	readonly active: boolean;
	readonly createdAt: string;
}

export const MAX_ACTIVE_BUDDY_SKILLS = 3;

const DICTIONARY_FILE = "dictionary.json";
const SKILLS_FILE = "skills.json";

export function buddyDictionaryPath(stateDir: string): string {
	return join(buddyDir(stateDir), DICTIONARY_FILE);
}

export function buddySkillsPath(stateDir: string): string {
	return join(buddyDir(stateDir), SKILLS_FILE);
}

export function listDictionaryWords(stateDir: string): readonly string[] {
	try {
		const parsed: unknown = JSON.parse(readFileSync(buddyDictionaryPath(stateDir), "utf8"));
		return Array.isArray(parsed) ? parsed.filter((w): w is string => typeof w === "string") : [];
	} catch {
		return [];
	}
}

export function addDictionaryWord(stateDir: string, rawWord: string): readonly string[] {
	const word = rawWord.trim();
	if (word.length === 0) throw new Error("dictionary word must not be empty");
	const words = [...listDictionaryWords(stateDir)];
	if (!words.some((w) => w.toLowerCase() === word.toLowerCase())) {
		words.push(word);
		mkdirSync(buddyDir(stateDir), { recursive: true, mode: 0o700 });
		writeFileAtomic(buddyDictionaryPath(stateDir), `${JSON.stringify(words, null, "\t")}\n`);
	}
	return words;
}

export function removeDictionaryWord(stateDir: string, rawWord: string): boolean {
	const key = rawWord.trim().toLowerCase();
	const words = listDictionaryWords(stateDir);
	const filtered = words.filter((w) => w.toLowerCase() !== key);
	if (filtered.length === words.length) return false;
	mkdirSync(buddyDir(stateDir), { recursive: true, mode: 0o700 });
	writeFileAtomic(buddyDictionaryPath(stateDir), `${JSON.stringify(filtered, null, "\t")}\n`);
	return true;
}

export function listBuddySkills(stateDir: string): readonly BuddySkill[] {
	try {
		const parsed: unknown = JSON.parse(readFileSync(buddySkillsPath(stateDir), "utf8"));
		return Array.isArray(parsed) ? (parsed as BuddySkill[]) : [];
	} catch {
		return [];
	}
}

function writeBuddySkills(stateDir: string, skills: readonly BuddySkill[]): void {
	mkdirSync(buddyDir(stateDir), { recursive: true, mode: 0o700 });
	writeFileAtomic(buddySkillsPath(stateDir), `${JSON.stringify(skills, null, "\t")}\n`);
}

export function addBuddySkill(
	stateDir: string,
	name: string,
	instructions: string,
	options: { readonly active?: boolean; readonly now?: () => Date } = {},
): BuddySkill {
	const cleanName = name.trim();
	const cleanInstructions = instructions.trim();
	if (cleanName.length === 0) throw new Error("skill name must not be empty");
	if (cleanInstructions.length === 0) throw new Error("skill instructions must not be empty");
	const skills = [...listBuddySkills(stateDir)];
	const activeCount = skills.filter((s) => s.active).length;
	const active = options.active ?? activeCount < MAX_ACTIVE_BUDDY_SKILLS;
	if (active && activeCount >= MAX_ACTIVE_BUDDY_SKILLS) {
		throw new Error(`all ${MAX_ACTIVE_BUDDY_SKILLS} active skill slots are full; disable one first`);
	}
	const existingIndex = skills.findIndex((s) => s.name.toLowerCase() === cleanName.toLowerCase());
	const skill: BuddySkill = {
		name: cleanName,
		instructions: cleanInstructions,
		active,
		createdAt: (options.now?.() ?? new Date()).toISOString(),
	};
	if (existingIndex === -1) {
		skills.push(skill);
	} else {
		skills[existingIndex] = skill;
	}
	writeBuddySkills(stateDir, skills);
	return skill;
}

export function setBuddySkillActive(stateDir: string, name: string, active: boolean): BuddySkill | undefined {
	const skills = [...listBuddySkills(stateDir)];
	const index = skills.findIndex((s) => s.name.toLowerCase() === name.trim().toLowerCase());
	if (index === -1) return undefined;
	const existing = skills[index];
	if (existing === undefined) return undefined;
	if (active && !existing.active) {
		const activeCount = skills.filter((s) => s.active).length;
		if (activeCount >= MAX_ACTIVE_BUDDY_SKILLS) {
			throw new Error(`all ${MAX_ACTIVE_BUDDY_SKILLS} active skill slots are full; disable one first`);
		}
	}
	const updated: BuddySkill = { ...existing, active };
	skills[index] = updated;
	writeBuddySkills(stateDir, skills);
	return updated;
}

export function removeBuddySkill(stateDir: string, name: string): boolean {
	const skills = listBuddySkills(stateDir);
	const filtered = skills.filter((s) => s.name.toLowerCase() !== name.trim().toLowerCase());
	if (filtered.length === skills.length) return false;
	writeBuddySkills(stateDir, filtered);
	return true;
}

export function composeBuddySystemContext(stateDir: string, bundleId?: string): string {
	const parts: string[] = [];
	if (bundleId !== undefined && bundleId.trim().length > 0) {
		const record = new KnowledgeStore({ stateDir }).read(bundleId.trim());
		if (record !== undefined) {
			const controls = Object.values(record.controls)
				.slice(0, 12)
				.map((c) => `${c.label} (${c.role})`);
			const menus = Object.values(record.menus)
				.slice(0, 6)
				.map((m) => m.path.join(" > "));
			const appBits: string[] = [];
			if (controls.length > 0) appBits.push(`controls=[${controls.join(", ")}]`);
			if (menus.length > 0) appBits.push(`menus=[${menus.join(", ")}]`);
			if (appBits.length > 0) {
				parts.push(`OpenCUA Learned UI for ${record.app}: ${appBits.join(" ")}`);
			}
		}
	}
	const activeSkills = listBuddySkills(stateDir).filter((s) => s.active);
	if (activeSkills.length > 0) {
		const lines = activeSkills.map((s) => `- ${s.name}: ${s.instructions}`);
		parts.push(`Active Buddy Skills:\n${lines.join("\n")}`);
	}
	const words = listDictionaryWords(stateDir);
	if (words.length > 0) {
		parts.push(`Personal Dictionary: ${words.join(", ")}`);
	}
	return parts.join("\n\n");
}
