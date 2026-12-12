#!/usr/bin/env bash
# 用 classic token fork awesome-dsh-plugin 并提交收录 PR（全程 API，curl 直连）。
set -u
cd "$(dirname "$0")/.."
TOKEN="${GH_TOKEN:?需要 GH_TOKEN}"
NODE="D:/dsh/data/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe"
UP=awesome-dsh-plugin/awesome-dsh-plugin
ME=gc233402-blip
FILE=data/plugins/gc233402-blip__dsh-pec-cg--work.yml
OUT=.tmp/catalog
mkdir -p "$OUT"
API=https://api.github.com

api() {
  local method="$1" url="$2" data="${3:-}"
  local args=(-s -m 60 -X "$method" -H "Authorization: Bearer $TOKEN"
    -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28"
    -H "content-type: application/json")
  if [ -n "$data" ]; then args+=(--data-binary "@$data"); fi
  for attempt in 1 2 3; do
    curl "${args[@]}" "$url"
    local code=$?
    if [ $code -eq 0 ]; then return 0; fi
    echo "  (curl $code, retry $attempt)" >&2
    sleep 2
  done
  return 1
}

echo "== identity =="
api GET "$API/user" > "$OUT/me.json"
"$NODE" -e "const j=require('./.tmp/catalog/me.json');console.log('login:',j.login)"

echo "== fork =="
api POST "$API/repos/$UP/forks" > "$OUT/fork.json"
"$NODE" -e "const j=require('./.tmp/catalog/fork.json');console.log('fork:',j.full_name||j.message)"

echo "== wait fork =="
BRANCH=""
for i in $(seq 1 30); do
  api GET "$API/repos/$ME/awesome-dsh-plugin" > "$OUT/repo.json"
  BRANCH=$("$NODE" -e "try{const j=require('./.tmp/catalog/repo.json');console.log(j.default_branch||'')}catch(e){console.log('')}" 2>/dev/null)
  [ -n "$BRANCH" ] && break
  sleep 3
done
echo "branch: ${BRANCH:-未就绪}"

cat > "$OUT/entry.yml" <<'YAML'
url: https://github.com/gc233402-blip/dsh-pec-cg/tree/main/work
name: gc233402-blip/dsh-pec-cg#work
category: remote
description:
  en: 'Phone gateway for DSH: pair by QR, control sessions and models, upload photos and files, and queue follow-ups while a turn runs.'
  zh: '手机远程控制电脑上的 DSH：扫码配对、会话与模型控制、拍照/相册/文件上传，任务运行中也能排队插话。'
icon: https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/market/icons/dsh-pec-cn.png
YAML

"$NODE" -e "
const fs=require('fs');
const yaml=fs.readFileSync('.tmp/catalog/entry.yml','utf8');
const body={message:'Add gc233402-blip/dsh-pec-cg (remote DSH phone gateway)',content:Buffer.from(yaml,'utf8').toString('base64'),branch:process.argv[1]};
fs.writeFileSync('.tmp/catalog/file.json',JSON.stringify(body));
" "$BRANCH"

echo "== put file =="
api PUT "$API/repos/$ME/awesome-dsh-plugin/contents/$FILE" "$OUT/file.json" > "$OUT/put.json"
"$NODE" -e "const j=require('./.tmp/catalog/put.json');console.log('file:',j.commit?.sha||j.message)"

PR_BODY=$'Adds **dsh-pec-cg** — a self-hosted DSH bundle that turns a phone into a remote control for the desktop Harness: QR pairing, session/model control, photo & file uploads, and queued follow-ups while a turn runs.\n\n- Source: https://github.com/gc233402-blip/dsh-pec-cg (plugin package lives in `work/`)\n- Bundle manifest: `work/package.json` declares `dsh.bundle.patch` → `work/cordis.patch.yml`\n- License: MIT (fork of dsh-PEC v2.0.6, also MIT)\n\nEntry follows `data/plugins/<owner>__<repo>--<subdir>.yml`, with `url` pointing at the `work/` subdirectory.'
"$NODE" -e "
const fs=require('fs');
fs.writeFileSync('.tmp/catalog/pr.json',JSON.stringify({
  title:'Add gc233402-blip/dsh-pec-cg (remote DSH phone gateway)',
  head:process.argv[1]+':'+process.argv[2],
  base:'main',
  body:process.argv[3],
}));
" "$ME" "$BRANCH" "$PR_BODY"

echo "== open PR =="
api POST "$API/repos/$UP/pulls" "$OUT/pr.json" > "$OUT/pr-resp.json"
"$NODE" -e "const j=require('./.tmp/catalog/pr-resp.json');console.log('PR:',j.html_url||j.message)"
