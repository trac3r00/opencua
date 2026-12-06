/** Groups of labels that mean the same control to a person. Lowercase; compared after whitespace collapse. */
export const INTENT_SYNONYM_GROUPS: readonly (readonly string[])[] = [
	["ok", "done", "confirm", "확인"],
	["cancel", "dismiss", "취소"],
	["close", "×", "x", "닫기"],
	["send", "submit", "post", "보내기", "전송"],
	["save", "저장"],
	["delete", "remove", "trash", "삭제"],
	["search", "find", "검색"],
	["next", "continue", "다음", "계속"],
	["back", "previous", "이전", "뒤로"],
	["sign in", "log in", "login", "로그인"],
	["sign up", "register", "가입"],
	["settings", "preferences", "설정"],
	["add", "new", "+", "추가"],
	["edit", "편집"],
	["share", "공유"],
	["more", "…", "⋯", "더보기"],
];

const GROUPS_BY_TERM: ReadonlyMap<string, ReadonlySet<number>> = (() => {
	const byTerm = new Map<string, Set<number>>();
	INTENT_SYNONYM_GROUPS.forEach((group, index) => {
		for (const term of group) {
			byTerm.set(term, (byTerm.get(term) ?? new Set<number>()).add(index));
		}
	});
	return byTerm;
})();

export function hasSynonyms(term: string): boolean {
	return GROUPS_BY_TERM.has(term);
}

/**
 * Whether two different labels mean the same control (OK and Done). Both inputs are already normalized (lowercase,
 * collapsed whitespace). A label is not its own synonym: equal labels already match as themselves.
 */
export function areSynonyms(left: string, right: string): boolean {
	if (left === right) {
		return false;
	}
	const leftGroups = GROUPS_BY_TERM.get(left);
	const rightGroups = GROUPS_BY_TERM.get(right);
	if (leftGroups === undefined || rightGroups === undefined) {
		return false;
	}
	for (const group of leftGroups) {
		if (rightGroups.has(group)) {
			return true;
		}
	}
	return false;
}
