// 上传的双路径回归：云端走 Vercel Blob，本地走磁盘。
// 云端分支此前没有测试覆盖，而它是「上传在 Vercel 上可用」的核心。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const putMock = vi.fn();

vi.mock('@vercel/blob', () => ({
  put: (...args: unknown[]) => putMock(...args),
}));

describe('savePhotoUpload', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    putMock.mockReset();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.resetModules();
  });

  it('云端（有 TURSO_DATABASE_URL）写入 Blob 并返回公开 URL', async () => {
    process.env.TURSO_DATABASE_URL = 'libsql://demo.turso.io';
    process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_demo';
    putMock.mockResolvedValue({ url: 'https://blob.example.com/photos/a.jpg' });

    const { savePhotoUpload } = await import('../src/lib/uploads');
    const file = new File([new Uint8Array([1, 2, 3])], 'a.jpg', { type: 'image/jpeg' });
    const src = await savePhotoUpload(file, 'a.jpg');

    expect(src).toBe('https://blob.example.com/photos/a.jpg');
    expect(putMock).toHaveBeenCalledTimes(1);
    const [pathname, , options] = putMock.mock.calls[0] as [string, unknown, Record<string, unknown>];
    expect(pathname).toBe('photos/a.jpg');
    // 公开可读 + 不加随机后缀（照片 src 要稳定可引用）
    expect(options.access).toBe('public');
    expect(options.addRandomSuffix).toBe(false);
    expect(options.contentType).toBe('image/jpeg');
  });

  it('本地（无 TURSO_DATABASE_URL）写磁盘并返回站内媒体路径', async () => {
    delete process.env.TURSO_DATABASE_URL;
    const { mkdtempSync, rmSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'fengyu-upload-'));
    process.env.CONTENT_UPLOADS = dir;

    try {
      const { savePhotoUpload } = await import('../src/lib/uploads');
      const file = new File([new Uint8Array([9, 9])], 'b.jpg', { type: 'image/jpeg' });
      const src = await savePhotoUpload(file, 'b.jpg');

      expect(src).toBe('/api/media/photos/b.jpg');
      expect(putMock).not.toHaveBeenCalled();
      expect(existsSync(join(dir, 'photos', 'b.jpg'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
