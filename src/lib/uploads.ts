import { mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { put } from '@vercel/blob';
import { isCloudBackend } from './db';

export const UPLOAD_ROOT = resolve(process.env.CONTENT_UPLOADS ?? './.data/uploads');

export function ensureUploadDir(subdir = 'photos'): string {
  const dir = resolve(UPLOAD_ROOT, subdir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 保存一张上传的图片，返回可直接放进 <img src> 的地址。
 * - 云端（Vercel Functions）：写入 Vercel Blob，返回公开 https URL（跨实例持久）。
 * - 本地（Docker、开发）：写磁盘 .data/uploads，返回站内 /api/media/... 路径。
 */
export async function savePhotoUpload(file: File, name: string): Promise<string> {
  if (isCloudBackend()) {
    const blob = await put(`photos/${name}`, file, {
      access: 'public',
      addRandomSuffix: false,
      contentType: file.type,
    });
    return blob.url;
  }

  const dir = ensureUploadDir('photos');
  await writeFile(join(dir, name), Buffer.from(await file.arrayBuffer()));
  return `/api/media/photos/${name}`;
}
