import { readFileSync, writeFileSync } from 'node:fs';

const path = 'D:/work/dsh-roam/plugins/dsh-roam/package.json';
const pkg = JSON.parse(readFileSync(path, 'utf8'));
pkg.version = '0.1.0';
pkg.description =
  'DSH Roam：跨会话、跨设备存活的任务板（8 个工具 + 工具守卫 + 只读 HTTP 面 + 会话面板 + 免重启热升级）';
pkg.files = [
  'index.js',
  'impl/*.js',
  'client.js',
  'cordis.patch.yml',
  'locale/en.json',
  'locale/zh.json',
  'icon.svg',
  'README.md',
];
writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
console.log(pkg.version, pkg.files.join(','));
