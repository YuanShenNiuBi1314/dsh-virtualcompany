#!/usr/bin/env node
// 把本插件装进某个 DSH profile：建立 @dsh-local 链接，并把依赖与 bundle 写进 package.json。
// 用法： node scripts/install.mjs [profileDir]
// 默认 profileDir = %USERPROFILE%/.dsh/profiles/desktop
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = 'dsh-virtualcompany';
const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profileDir =
  process.argv[2] || path.join(os.homedir(), '.dsh', 'profiles', 'desktop');
const manifestPath = path.join(profileDir, 'package.json');

if (!fs.existsSync(manifestPath)) {
  console.error(`不是 DSH profile：缺少 ${manifestPath}`);
  process.exit(1);
}

const target = path.join(profileDir, 'node_modules', '@dsh-local', 'virtualcompany');
fs.mkdirSync(path.dirname(target), { recursive: true });
if (fs.existsSync(target)) {
  console.log(`已存在：${target}`);
} else {
  fs.symlinkSync(pluginDir, target, 'junction');
  console.log(`已链接：${target} -> ${pluginDir}`);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.dependencies ??= {};
manifest.dsh ??= {};
manifest.dsh.profile ??= {};
manifest.dsh.profile.bundles ??= [];

const spec = `link:${pluginDir.replaceAll('\\', '/')}`;
const changed = [];
if (manifest.dependencies[PKG] !== spec) {
  manifest.dependencies[PKG] = spec;
  changed.push('dependencies');
}
if (!manifest.dsh.profile.bundles.includes(PKG)) {
  manifest.dsh.profile.bundles.push(PKG);
  changed.push('dsh.profile.bundles');
}
if (changed.length) {
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`已更新 ${manifestPath}：${changed.join(' + ')}`);
} else {
  console.log('package.json 已是最新，无需改动');
}
console.log('完成。请新开一个会话，确认 virtualcompany_intake 等工具出现。');
