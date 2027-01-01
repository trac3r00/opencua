#!/usr/bin/env bash
# Rebase open same-repo pull requests onto their base when that base has moved.
# A successful rebase force-pushes the pull request branch.
# Drafts, forks, and pull requests labeled no-auto-rebase are left alone.
# A conflict is reported on the pull request; the branch is not rewritten.
set -euo pipefail

repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
dry="${DRY_RUN:-0}"
skip_label="no-auto-rebase"
conflict_label="needs-rebase"
failed=0

need() {
	command -v "$1" >/dev/null 2>&1 || {
		echo "missing command: $1" >&2
		exit 1
	}
}
need gh
need git
need jq

if [ "$dry" != "1" ]; then
	git config user.name "github-actions[bot]"
	git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
	if ! gh label list --repo "$repo" --limit 200 --json name --jq '.[].name' | grep -Fxq "$conflict_label"; then
		gh label create "$conflict_label" --repo "$repo" --color B60205 --description "Auto-rebase stopped on a conflict"
	fi
fi

if ! pr_numbers=$(gh api --paginate "repos/${repo}/pulls?state=open&per_page=100" --jq '.[].number'); then
	echo "failed to list open pull requests" >&2
	exit 1
fi
numbers=()
if [ -n "$pr_numbers" ]; then
	mapfile -t numbers <<<"$pr_numbers"
fi

clear_conflict_label() {
	local number="$1"
	local labels="$2"
	if [ "$dry" = "1" ]; then
		return 0
	fi
	if grep -Fxq "$conflict_label" <<<"$labels"; then
		gh pr edit "$number" --repo "$repo" --remove-label "$conflict_label" || failed=1
	fi
}

updated=0
for _pass in 1 2 3 4 5; do
	progress=0
	for number in "${numbers[@]}"; do
		if ! pr=$(gh pr view "$number" --repo "$repo" --json state,isDraft,isCrossRepository,labels,headRefName,baseRefName); then
			echo "#$number failed to read pull request" >&2
			failed=1
			continue
		fi
		state=$(jq -r '.state' <<<"$pr")
		draft=$(jq -r '.isDraft' <<<"$pr")
		cross=$(jq -r '.isCrossRepository' <<<"$pr")
		head=$(jq -r '.headRefName' <<<"$pr")
		base=$(jq -r '.baseRefName' <<<"$pr")
		labels=$(jq -r '.labels[].name' <<<"$pr")
		if [ "$state" != "OPEN" ]; then
			echo "#$number skip: not open"
			continue
		fi
		if [ "$draft" = "true" ] || [ "$cross" = "true" ]; then
			echo "#$number skip: draft or fork"
			continue
		fi
		if grep -Fxq "$skip_label" <<<"$labels"; then
			echo "#$number skip: labeled $skip_label"
			continue
		fi
		if ! git fetch --quiet origin "$base" "$head"; then
			echo "#$number failed to fetch $base or $head" >&2
			failed=1
			continue
		fi
		if git merge-base --is-ancestor "origin/$base" "origin/$head"; then
			echo "#$number current with $base"
			clear_conflict_label "$number" "$labels"
			continue
		fi
		echo "#$number behind $base"
		if [ "$dry" = "1" ]; then
			continue
		fi
		git checkout --quiet -B "$head" "origin/$head"
		if git rebase "origin/$base"; then
			if ! git push --force-with-lease="refs/heads/$head:$(git rev-parse "origin/$head")" origin "HEAD:refs/heads/$head"; then
				echo "#$number push failed" >&2
				failed=1
				continue
			fi
			# A push with the workflow token does not start the pull_request workflow.
			if ! gh workflow run ci.yml --repo "$repo" --ref "$head"; then
				echo "#$number CI dispatch failed" >&2
				failed=1
			fi
			clear_conflict_label "$number" "$labels"
			echo "#$number rebased onto $base and force-pushed"
			progress=1
			updated=1
		else
			if ! git rebase --abort; then
				echo "#$number failed to abort rebase" >&2
				exit 1
			fi
			if ! grep -Fxq "$conflict_label" <<<"$labels"; then
				gh pr comment "$number" --repo "$repo" --body "Auto-rebase could not rebase \`$head\` onto \`$base\` because of conflicts. The branch was left unchanged. Resolve the conflicts and push, or add the \`$skip_label\` label to leave this pull request out of later runs." || failed=1
				gh pr edit "$number" --repo "$repo" --add-label "$conflict_label" || failed=1
			fi
			echo "#$number conflict with $base; left unchanged"
		fi
	done
	if [ "$progress" -eq 0 ]; then
		break
	fi
done

if [ "$updated" -eq 1 ]; then
	echo "updated at least one pull request"
fi
exit "$failed"
