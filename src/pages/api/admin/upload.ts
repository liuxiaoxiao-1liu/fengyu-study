import type { APIRoute } from 'astro';
import { randomUUID } from 'node:crypto';
import { requireAdmin } from '../../../lib/admin-auth';
import { isCloudBackend } from '../../../lib/db';
import { savePhotoUpload } from '../../../lib/uploads';
import { json } from '../../../lib/http';

export const prerender = false;

// Vercel Functions 的请求体上限是 4.5 MB，云端放宽到 4 MB 会直接被平台截断；
// 本地（Docker/开发）没有这个限制，维持 8 MB。
const MAX_BYTES = isCloudBackend() ? 4 * 1024 * 1024 : 8 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

export const POST: APIRoute = async ({ request }) => {
  const denied = requireAdmin(request);
  if (denied) return denied;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return json({ ok: false, error: 'invalid_form' }, 400);
  }

  const file = form.get('file');
  if (!(file instanceof File) || file.size === 0) {
    return json({ ok: false, error: 'missing_file', message: '请选择图片文件' }, 422);
  }
  if (file.size > MAX_BYTES) {
    const maxMb = Math.floor(MAX_BYTES / 1024 / 1024);
    return json({ ok: false, error: 'file_too_large', message: `图片不能超过 ${maxMb} MB` }, 413);
  }
  const ext = IMAGE_TYPES[file.type];
  if (!ext) {
    return json({ ok: false, error: 'unsupported_type', message: '只支持 JPG / PNG / WebP / GIF / AVIF' }, 415);
  }

  const name = `${Date.now()}-${randomUUID()}.${ext}`;
  let url: string;
  try {
    url = await savePhotoUpload(file, name);
  } catch (error) {
    // 云端最常见的是 BLOB_READ_WRITE_TOKEN 没配（@vercel/blob 直接抛错）。
    // 不加这层会被框架转成空响应体的 500，前端 JSON.parse 崩掉，
    // 运维也看不出根因，所以这里统一转成带指引的 JSON。
    const reason = error instanceof Error ? error.message : String(error);
    const missingBlob = /blob/i.test(reason) && /(credential|token)/i.test(reason);
    console.error('[upload] 保存失败:', reason);
    return json(
      {
        ok: false,
        error: missingBlob ? 'blob_not_configured' : 'upload_failed',
        message: missingBlob
          ? '云端未配置 Vercel Blob（BLOB_READ_WRITE_TOKEN），暂时无法上传图片'
          : '图片保存失败，请稍后重试',
      },
      missingBlob ? 503 : 500,
    );
  }

  return json({ ok: true, url, filename: name }, 201);
};
