// @ts-check
import { defineConfig } from 'astro/config';

// 环境适配器：
// - 云端（Vercel Functions，设置了 TURSO_DATABASE_URL 或 VERCEL）：@astrojs/vercel。
// - 本地 / Docker：@astrojs/node standalone，保持原行为。
const isCloud = Boolean(process.env.TURSO_DATABASE_URL || process.env.VERCEL);

let adapter;
if (isCloud) {
  adapter = (await import('@astrojs/vercel')).default();
} else {
  adapter = (await import('@astrojs/node')).default({
    mode: 'standalone',
    // 图片上传需要较大请求体（应用层上限：本地 8 MB / 云端 4 MB）；留言/订阅接口仍各自限制。
    bodySizeLimit: 12 * 1024 * 1024,
  });
}

// 站点对外地址由 PUBLIC_SITE_URL 指定；未设置时用占位域名。
// 绑定域名时改这里与 deploy/nginx.container.conf 的 server_name，再执行 npm run deploy:docker。
export default defineConfig({
  site: process.env.PUBLIC_SITE_URL ?? 'https://example.com',
  // Astro 7：static 即默认且等同旧 hybrid——未标记页面静态预渲染，
  // 以下路由标记 prerender = false 后请求时动态执行：
  // /、/essays/、/essays/[slug]/、/reading/、/photos/、/guestbook/、/rss.xml、/sitemap.xml、/api/**。
  output: 'static',
  adapter,
  // 本站不用 Astro session，关掉以免容器只读文件系统时写缓存目录
  session: false,
  trailingSlash: 'ignore',
  build: {
    format: 'directory',
  },
});
