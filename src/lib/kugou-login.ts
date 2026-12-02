import { createHash, randomBytes } from 'node:crypto';
import {
  readKugouConfig,
  saveKugouSession,
  disableKugouSession,
  getKugouSession,
  readKugouSettings,
  acceptKugouSession,
  rejectKugouSession,
} from './kugou-session';
import { listKugouPlaylists, resetKugouRuntime } from './kugou';

const WEB_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
/**
 * 扫码登录必须用「客户端身份」签发，不能用 H5 网页身份。
 *
 * 踩过的坑：原先用 appid=1001 / clientver=8131（H5 网页登录），扫码能成功、
 * 也拿到了 token，但那个 token 是网页会话身份，酷狗云歌单服务
 * （/v7/get_all_list，即后台「我的歌单」）一律返回 20017，导致登录后选不了歌单。
 * 实测改成客户端身份 appid=1005 / clientver=20489 后，
 * 同一账号的 .env 客户端 token 能正常拉全部歌单；二维码生成对两者都返回成功，
 * 所以问题只出在换取到的 token 身份上。
 */
const APPID = '1005';
const SRCAPPID = '2919';
const CLIENTVER = '20489';
const H5_URL = `https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=${APPID}&`;

type SignedParams = Record<string, string>;

export type QrLoginState = {
  key: string;
  mid: string;
  dfid: string;
  createdAt: number;
};

const qrStates = new Map<string, QrLoginState>();
const QR_TTL_MS = 5 * 60 * 1000;

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function webSignature(params: SignedParams): string {
  const raw = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('');
  return createHash('md5').update(`${WEB_SALT}${raw}${WEB_SALT}`).digest('hex').toUpperCase();
}

async function signedGet(path: string, params: SignedParams): Promise<any> {
  const signed: SignedParams = { ...params, srcappid: SRCAPPID };
  signed.signature = webSignature(signed);
  const url = `https://login-user.kugou.com${path}?${new URLSearchParams(signed).toString()}`;
  const response = await fetch(url, {
    headers: {
      accept: 'application/json',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`kugou_http_${response.status}`);
  return response.json();
}

function baseParams(mid: string, dfid: string): SignedParams {
  return {
    appid: APPID,
    srcappid: SRCAPPID,
    clientver: CLIENTVER,
    clienttime: String(Math.floor(Date.now() / 1000)),
    mid,
    uuid: mid,
    dfid,
    plat: '3',
  };
}

/** 生成酷狗扫码登录二维码；二维码图片由酷狗直接返回 base64，不经过第三方。 */
export async function createQrLogin(): Promise<{
  key: string;
  qrcode: string;
  image: string;
  url: string;
  expiresAt: number;
}> {
  const mid = randomHex(16);
  const dfid = randomHex(12);
  const body = await signedGet('/v2/qrcode', {
    ...baseParams(mid, dfid),
    type: '1',
    qrcode_txt: H5_URL,
  });
  const data = body?.data;
  if (body?.status !== 1 || !data?.qrcode || !data?.qrcode_img) {
    throw new Error(`kugou_qr_failed:${body?.error_code ?? 'unknown'}`);
  }
  const key = String(data.qrcode);
  qrStates.set(key, { key, mid, dfid, createdAt: Date.now() });
  // 清掉过期的临时状态
  for (const [id, state] of qrStates) {
    if (Date.now() - state.createdAt > QR_TTL_MS) qrStates.delete(id);
  }
  return {
    key,
    qrcode: data.qrcode,
    image: data.qrcode_img,
    url: `${H5_URL}qrcode=${key}`,
    expiresAt: Date.now() + QR_TTL_MS,
  };
}

export type QrCheckResult =
  | { status: 'waiting' | 'scanned' | 'expired'; message: string }
  | { status: 'success'; message: string; user: { userid: string; masked: string } };

export async function checkQrLogin(key: string): Promise<QrCheckResult> {
  const state = qrStates.get(key);
  if (!state) return { status: 'expired', message: '二维码状态已过期，请重新生成' };
  const body = await signedGet('/v2/get_userinfo_qrcode', {
    ...baseParams(state.mid, state.dfid),
    qrcode: key,
  });
  const data = body?.data ?? {};
  if (body?.status !== 1) throw new Error(`kugou_qr_check_failed:${body?.error_code ?? 'unknown'}`);
  const status = Number(data.status);
  if (status === 4 && data.token && data.userid) {
    const previous = await getKugouSession();
    await saveKugouSession({
      userid: String(data.userid),
      token: String(data.token),
      vipToken: previous?.vipToken || process.env.KUGOU_VIP_TOKEN || '',
      vipType: previous?.vipType || process.env.KUGOU_VIP_TYPE || '0',
      mid: state.mid,
      guid: state.mid,
      dfid: state.dfid,
    });
    qrStates.delete(key);
    // 新会话写入后，先解除「已失效」标记，再实地验证它是否真能拉到歌单。
    acceptKugouSession();
    resetKugouRuntime();

    // 验证：扫码拿到的 token 未必被云歌单服务认可（历史上 H5 身份就不被认可）。
    // 这里实地拉一次歌单；失败就标记失效并回落到 .env，避免写死一个坏会话。
    let verified = true;
    try {
      await listKugouPlaylists();
    } catch {
      verified = false;
      rejectKugouSession();
      resetKugouRuntime();
    }

    const userid = String(data.userid);
    return {
      status: 'success',
      message: verified
        ? '登录成功'
        : '登录成功，但该登录态读不到歌单，站内已暂时沿用服务器 .env 的会话（可继续用，歌单以 .env 为准）',
      user: { userid, masked: maskUserid(userid) },
    };
  }
  if (status === 2) return { status: 'scanned', message: '已扫码，请在手机上确认登录' };
  if (status === 0) {
    qrStates.delete(key);
    return { status: 'expired', message: '二维码已过期，请重新生成' };
  }
  return { status: 'waiting', message: '等待扫码' };
}

export function maskUserid(userid: string): string {
  if (userid.length <= 6) return `${userid.slice(0, 2)}***`;
  return `${userid.slice(0, 3)}***${userid.slice(-3)}`;
}

export async function kugouLoginStatus(): Promise<{
  configured: boolean;
  source: 'file' | 'env' | null;
  userid: string | null;
  playlistName: string;
  sessionFile: boolean;
}> {
  const config = await readKugouConfig();
  const playlistName = ((await readKugouSettings()).playlistName || process.env.KUGOU_PLAYLIST_NAME || '').trim();
  if (!config) {
    return {
      configured: false,
      source: null,
      userid: null,
      playlistName,
      sessionFile: Boolean(await getKugouSession()),
    };
  }
  return {
    configured: true,
    source: config.source,
    userid: maskUserid(config.userid),
    playlistName,
    sessionFile: Boolean(await getKugouSession()),
  };
}

export async function kugouLogout(): Promise<void> {
  await disableKugouSession();
  // 退出时清掉失效标记，否则下次重新扫码前会一直沿用旧判断。
  acceptKugouSession();
  resetKugouRuntime();
}
