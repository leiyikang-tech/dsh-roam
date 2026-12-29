#!/usr/bin/env node
/**
 * 用仓库已有的 git 凭证发 GitHub Release 并上传 tgz。
 *
 * 为什么不是 gh：gh 需要单独登录，而 git push 已经能成功——说明凭证在
 * Windows 凭证管理器里（git credential fill 能取到）。这里直接用它调 REST API，
 * 避免"明明能推送却发不了 release"。
 *
 * 用法：node tools/publish-release.mjs --tag v0.1.5 --asset dist/local-dsh-roam-0.1.5.tgz
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';

const args = process.argv.slice(2);
const argOf = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};

const tag = argOf('--tag');
const assetPath = argOf('--asset');
const repo = argOf('--repo', 'leiyikang-tech/dsh-roam');
const target = argOf('--target', 'main');
if (!tag || !assetPath) {
  console.error('用法：node tools/publish-release.mjs --tag v0.1.5 --asset dist/local-dsh-roam-0.1.5.tgz');
  process.exit(2);
}

function credential() {
  const out = execFileSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
  });
  const lines = out.split('\n');
  const pick = (key) => (lines.find((line) => line.startsWith(`${key}=`)) ?? '').slice(key.length + 1);
  const token = pick('password');
  if (!token) throw new Error('git 凭证里没有 token');
  return { username: pick('username'), token };
}

const { token } = credential();
const headers = {
  authorization: `Bearer ${token}`,
  'user-agent': 'dsh-roam-release',
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
};

const body = readFileSync(assetPath);
const sha256 = createHash('sha256').update(body).digest('hex').toUpperCase();
const sizeKb = Math.round(statSync(assetPath).size / 1024);

async function api(path, init = {}) {
  const response = await fetch(`https://api.github.com${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

// 1) 已存在就复用（幂等），否则创建
let release = (await api(`/repos/${repo}/releases/tags/${tag}`)).json;
if (!release?.id) {
  const created = await api(`/repos/${repo}/releases`, {
    method: 'POST',
    body: JSON.stringify({
      tag_name: tag,
      target_commitish: target,
      name: `DSH Roam ${tag}`,
      draft: false,
      prerelease: false,
      body: [
        'DSH Roam 插件安装包（Host 侧）。',
        '',
        `- 包名：\`@local/dsh-roam\``,
        `- 版本：\`${tag.replace(/^v/, '')}\``,
        `- 大小：${sizeKb} KB，零依赖`,
        `- 适配 DSH：\`>=0.2.2-0 <2.0.0-0\``,
        `- SHA256：\`${sha256}\``,
        '',
        '安装（一条命令）：',
        '```bash',
        `dsh plugin --profile <profile名> add https://github.com/${repo}/releases/download/${tag}/${basename(assetPath)}`,
        '```',
        '',
        '机制与验收见仓库 `docs/two-machine-mechanism.md`、`docs/install-one-step.md`。',
      ].join('\n'),
    }),
  });
  if (created.status >= 300) {
    console.error('创建 release 失败：', created.status, created.text.slice(0, 400));
    process.exit(1);
  }
  release = created.json;
  console.log(`已创建 release ${tag}（id ${release.id}）`);
} else {
  console.log(`release ${tag} 已存在（id ${release.id}），复用`);
}

// 2) 已上传就跳过
const existing = (release.assets ?? []).find((item) => item.name === basename(assetPath));
if (existing) {
  console.log(`资产已存在，跳过上传：${existing.name}（${Math.round(existing.size / 1024)} KB）`);
  console.log(`下载地址：${existing.browser_download_url}`);
  process.exit(0);
}

// 3) 上传
const uploadUrl = `https://uploads.github.com/repos/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(basename(assetPath))}`;
const uploaded = await fetch(uploadUrl, {
  method: 'POST',
  headers: { ...headers, 'content-type': 'application/octet-stream', 'content-length': String(body.length) },
  body,
});
const uploadedText = await uploaded.text();
if (uploaded.status >= 300) {
  console.error('上传失败：', uploaded.status, uploadedText.slice(0, 400));
  process.exit(1);
}
const asset = JSON.parse(uploadedText);
console.log(`已上传：${asset.name}（${Math.round(asset.size / 1024)} KB）`);
console.log(`下载地址：${asset.browser_download_url}`);
console.log(`SHA256（本地计算）：${sha256}`);
