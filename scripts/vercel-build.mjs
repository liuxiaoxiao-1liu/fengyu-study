/**
 * Vercel 构建入口（vercel.json buildCommand 指定）。
 *
 * 1. 执行标准构建：npm run build（Astro 会根据 VERCEL/TURSO_DATABASE_URL 环境变量
 *    自动选择 @astrojs/vercel adapter）。
 * 2. 构建完成后把函数目录（.vercel/output/functions 下每个 .func 目录）
 *    里的 .vc-config.json 的 Node runtime patch 成 package.json engines.node
 *    指定的主版本。
 *
 * 为什么需要 patch：@astrojs/vercel 11.x 的 SUPPORTED_NODE_VERSIONS 表最高只到
 * nodejs24.x（2026-12 尚未收录 Node 26），本地/构建机 Node 26 会被它回落写成
 * nodejs24.x；而 Vercel 平台 Node.js 26 LTS 已 GA 且为默认 runtime。项目约束
 * engines.node >= 26，因此构建后把 runtime 修正为 nodejs26.x。
 */

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

// 1) 标准构建
try {
  execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });
} catch (error) {
  console.error('[vercel-build] astro build 失败:', error.message);
  process.exit(1);
}

// 2) 解析 engines.node 主版本
let enginesMajor = null;
try {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const range = String(pkg.engines?.node ?? '');
  const match = range.match(/(\d+)/);
  if (match) enginesMajor = Number(match[1]);
} catch {
  // 忽略，回落到不做 patch
}
if (!enginesMajor) {
  console.warn('[vercel-build] 未在 package.json engines.node 中找到主版本，跳过 runtime patch');
  process.exit(0);
}
const targetRuntime = `nodejs${enginesMajor}.x`;
if (enginesMajor < 22) {
  console.warn(`[vercel-build] engines.node=${enginesMajor} 过旧（Vercel 当前支持 22/24/26），跳过 patch`);
  process.exit(0);
}

// 3) 遍历并改写 .vercel/output/functions/**/.vc-config.json
const outDir = join(root, '.vercel', 'output', 'functions');
let patched = 0;
function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.name === '.vc-config.json') {
      try {
        const config = JSON.parse(readFileSync(full, 'utf8'));
        if (typeof config.runtime === 'string' && config.runtime.startsWith('nodejs')) {
          const prev = config.runtime;
          config.runtime = targetRuntime;
          writeFileSync(full, `${JSON.stringify(config, null, '\t')}\n`);
          console.log(`[vercel-build] ${full.replace(root + '/', '')}: ${prev} -> ${config.runtime}`);
          patched += 1;
        }
      } catch (error) {
        console.warn(`[vercel-build] 跳过 ${full}:`, error.message);
      }
    }
  }
}
walk(outDir);
console.log(`[vercel-build] runtime patch 完成：${patched} 个函数 → ${targetRuntime}`);
process.exit(0);
