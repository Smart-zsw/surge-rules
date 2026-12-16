#!/usr/bin/env bash
# 把报告追加到仓库里未关闭的「规则待处理」Issue；没有时新建。报告文件不存在或为空时不做任何事。
# 用法：scripts/report-issue.sh <报告文件>（需要 GH_TOKEN）
set -euo pipefail
report=$1
[ -s "$report" ] || exit 0
title='规则待处理'
body=$(printf '%s\n\n%s\n\n%s' "$(date -u +%Y-%m-%d)" "$(cat "$report")" "[运行记录](${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID})")
cat "$report" >> "$GITHUB_STEP_SUMMARY"
number=$(gh issue list --state open --limit 100 --json number,title --jq ".[] | select(.title == \"$title\") | .number" | head -n 1)
if [ -n "$number" ]; then
  gh issue comment "$number" --body "$body"
else
  gh issue create --title "$title" --body "$body"
fi
