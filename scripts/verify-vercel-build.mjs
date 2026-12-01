#!/usr/bin/env node
/**
 * Vercel 云端构建验证（CI 用）：
 *  1. 用占位 Turso URL 跑一次 npm run vercel:build（云端 adapter 分支）
 *  2. 扫描 .vercel/output/functions 下每个 .vc-config.json，
 *     断言全部 nodejs 开头 runtime 都被 patch 成 engines.node 指定的大版本
 *
 * 用法：node scripts/verify-vercel-build.mjs（需网络装依赖已就绪）
 * 退出码 0 = 通过；非 0 = 云端构建或 runtime patch 回归。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUTPUT = join(ROOT, '.vercel', 'output', 'functions');

/** 从 package.json engines.node 推导目标 runtime 大版本（与 vercel-build.mjs 同一解析）。 */
function targetRuntime() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const match = String(pkg.engines?.node ?? '').match(/(\d+)/);
  if (!match) throw new Error('package.json engines.node 缺失或格式不支持，无法推导目标 runtime');
  const major = Number(match[1]);
  if (major < 22) throw new Error(`engines.node=${major} 过旧，Vercel 当前支持 22/24/26`);
  return `nodejs${major}.x`;
}

function findVcConfigs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) findVcConfigs(full, out);
    else if (entry.isFile() && entry.name === '.vc-config.json') out.push(full);
  }
  return out;
}

const target = targetRuntime();
console.log(`目标 runtime：${target}（来自 package.json engines.node）`);

execFileSync('npm', ['run', 'vercel:build'], {
  cwd: ROOT,
  env: { ...process.env, TURSO_DATABASE_URL: 'libsql://placeholder.invalid', ASTRO_TELEMETRY_DISABLED: '1' },
  stdio: 'inherit',
});

if (!existsSync(OUTPUT)) {
  console.error(`找不到 ${OUTPUT} —— vercel:build 未生成云端构建产物？`);
  process.exit(1);
}

const configs = findVcConfigs(OUTPUT).filter((p) => {
  try {
    const cfg = JSON.parse(readFileSync(p, 'utf8'));
    return typeof cfg.runtime === 'string' && cfg.runtime.startsWith('nodejs');
  } catch {
    return false;
  }
});

if (configs.length === 0) {
  console.error('未找到任何 nodejs runtime 的 .vc-config.json，无法验证 patch');
  process.exit(1);
}

let failed = 0;
for (const p of configs) {
  const cfg = JSON.parse(readFileSync(p, 'utf8'));
  const ok = cfg.runtime === target;
  console.log(`  ${ok ? '✓' : '✗'} ${p.replace(ROOT + '/', '')}: ${cfg.runtime}`);
  if (!ok) failed++;
}

if (failed > 0) {
  console.error(`runtime patch 回归：${failed} 个函数未 patch 到 ${target}`);
  process.exit(1);
}
console.log(`✓ Vercel 云端构建 + runtime patch 验证通过（${configs.length} 个函数）`);
