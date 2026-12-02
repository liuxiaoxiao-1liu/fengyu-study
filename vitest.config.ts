import { defineConfig } from 'vitest/config';

// 带 TEST_PG_URL 时会有多个 e2e 测试文件共用同一个 Postgres 库
// （各自 DROP/CREATE 同一批表），并行跑必然互相踩踏。
// 这些 PG 测试本来只在本地/CI 显式提供库时启用，整套跑完不到 1 秒，
// 因此直接关掉文件级并行换取确定性。
const usePg = Boolean(process.env.TEST_PG_URL);

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    restoreMocks: true,
    clearMocks: true,
    ...(usePg ? { fileParallelism: false } : {}),
  },
});
