import crypto from 'node:crypto';
import { EmbedBuilder } from 'discord.js';
import { getUser, save } from './store.js';

const RIOT_AUTH_URL = 'https://auth.riotgames.com/api/v1/authorization';
const RIOT_AUTHORIZE_URL =
  'https://auth.riotgames.com/authorize?redirect_uri=https%3A%2F%2Fplayvalorant.com%2Fopt_in&client_id=play-valorant-web-prod&response_type=token%20id_token&nonce=1&scope=account%20openid';
const RIOT_CLIENT_AUTHORIZE_URL =
  'https://auth.riotgames.com/authorize?redirect_uri=http%3A%2F%2Flocalhost%2Fredirect&client_id=riot-client&response_type=token%20id_token&nonce=1&scope=account%20openid';
const RIOT_ENTITLEMENTS_URL = 'https://entitlements.auth.riotgames.com/api/token/v1';
const RIOT_USERINFO_URL = 'https://auth.riotgames.com/userinfo';
const RIOT_GEO_URL = 'https://riot-geo.pas.si.riotgames.com/pas/v1/product/valorant';

const VP_CURRENCY_ID = '85ad13f7-3d1b-5128-9eb2-7cd8ee0b5741';
const CLIENT_PLATFORM = Buffer.from(
  JSON.stringify({
    platformType: 'PC',
    platformOS: 'Windows',
    platformOSVersion: '10.0.19042.1.256.64bit',
    platformChipset: 'Unknown',
  }),
).toString('base64');

const DEFAULT_CLIENT_VERSION = 'release-09.11-shipping-10-2970091';
const RIOT_USER_AGENT = 'RiotClient/99.0.0.2286614.4398744 rso-auth (Windows;10;;Professional, x64)';

const TIER_COLORS = {
  Select: 0x5a9fe2,
  Deluxe: 0x009587,
  Premium: 0xd1548d,
  Exclusive: 0xf5955b,
  Ultra: 0xfad663,
};

const TIER_EMOJI = {
  Select: '🔹',
  Deluxe: '💚',
  Premium: '🩷',
  Exclusive: '🧡',
  Ultra: '💛',
};

// Cache metadata từ valorant-api.com (tránh gọi lại nhiều lần)
let skinLevelMap = new Map(); // levelUuid -> { displayName, displayIcon, tierName, tierColor, tierIcon }
let tierMap = new Map(); // tierUuid -> { devName, displayName, displayIcon, highlightColor }
let cachedClientVersion = DEFAULT_CLIENT_VERSION;
let lastMetadataSync = 0;

// Lưu phiên 2FA tạm thời trong RAM (tự hết hạn sau 5 phút)
const pending2FA = new Map(); // discordUserId -> { cookies, expiresAt, emailHint }

function fetchWithTimeout(url, options = {}, timeoutMs = 15_000) {
  return fetch(url, { ...options, signal: options.signal ?? AbortSignal.timeout(timeoutMs) });
}

// ---------------- Encryption Helpers ----------------
function getEncryptionKey() {
  const secret = process.env.VALORANT_SECRET || process.env.DISCORD_TOKEN || 'local-dev-fallback-key';
  return crypto.createHash('sha256').update(secret).digest();
}

function encryptText(plain) {
  if (!plain) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptText(payload) {
  if (!payload) return null;
  const parts = String(payload).split(':');
  if (parts.length !== 3) return null;
  const [ivHex, tagHex, dataHex] = parts;
  const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
  return decrypted.toString('utf8');
}

// ---------------- Cookie & Auth Helpers ----------------
function extractCookies(headers, existing = {}) {
  const jar = { ...existing };
  const setCookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const firstPart = raw.split(';')[0];
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx > 0) {
      const name = firstPart.slice(0, eqIdx).trim();
      const val = firstPart.slice(eqIdx + 1).trim();
      jar[name] = val;
    }
  }
  return jar;
}

function formatCookieHeader(jar) {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function parseTokensFromUri(uri) {
  const trimmed = uri.trim();
  const hashIdx = trimmed.indexOf('#');
  const queryIdx = trimmed.indexOf('?');
  let rawParams = '';
  if (hashIdx !== -1) {
    rawParams = trimmed.slice(hashIdx + 1);
  } else if (queryIdx !== -1) {
    rawParams = trimmed.slice(queryIdx + 1);
  } else if (trimmed.includes('access_token=')) {
    rawParams = trimmed;
  }
  const params = new URLSearchParams(rawParams);
  const accessToken = params.get('access_token');
  const idToken = params.get('id_token');
  const expiresIn = Number(params.get('expires_in') || 3600);
  if (!accessToken) return null;
  return { accessToken, idToken, expiresIn };
}

function parseCookieInput(raw) {
  const s = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!s) return null;
  // Nếu là chuỗi nhiều cookie dạng "ssid=...; tdid=..."
  if (s.includes('=')) {
    const jar = {};
    for (const part of s.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
        if (k && v) jar[k] = v;
      }
    }
    return jar.ssid ? jar : null;
  }
  return { ssid: s };
}

// ---------------- Metadata Sync (valorant-api.com) ----------------
export async function ensureValorantMetadata(force = false) {
  const now = Date.now();
  if (!force && skinLevelMap.size > 0 && now - lastMetadataSync < 6 * 60 * 60 * 1000) {
    return;
  }

  const [verRes, tierRes, skinRes] = await Promise.all([
    fetchWithTimeout('https://valorant-api.com/v1/version').then((r) => r.json()).catch(() => null),
    fetchWithTimeout('https://valorant-api.com/v1/contenttiers').then((r) => r.json()).catch(() => null),
    fetchWithTimeout('https://valorant-api.com/v1/weapons/skins').then((r) => r.json()).catch(() => null),
  ]);

  if (verRes?.data?.riotClientVersion) {
    cachedClientVersion = verRes.data.riotClientVersion;
  }

  if (Array.isArray(tierRes?.data)) {
    const nextTiers = new Map();
    for (const t of tierRes.data) {
      nextTiers.set(t.uuid, {
        devName: t.devName,
        displayName: t.displayName,
        displayIcon: t.displayIcon,
        highlightColor: t.highlightColor,
      });
    }
    tierMap = nextTiers;
  }

  if (Array.isArray(skinRes?.data)) {
    const nextSkins = new Map();
    for (const skin of skinRes.data) {
      const tier = tierMap.get(skin.contentTierUuid);
      const tierName = tier?.devName || 'Select';
      const fallbackIcon = skin.displayIcon || skin.chromas?.[0]?.displayIcon || skin.levels?.[0]?.displayIcon || null;

      for (const lvl of skin.levels || []) {
        nextSkins.set(lvl.uuid, {
          skinUuid: skin.uuid,
          displayName: skin.displayName || lvl.displayName,
          displayIcon: lvl.displayIcon || fallbackIcon,
          tierName,
          tierColor: TIER_COLORS[tierName] ?? 0xfa4454,
          tierEmoji: TIER_EMOJI[tierName] ?? '🔫',
          tierIcon: tier?.displayIcon || null,
        });
      }
    }
    skinLevelMap = nextSkins;
    lastMetadataSync = now;
  }
}

// ---------------- Riot Auth Flow ----------------
async function fetchRiotSessionDetails(accessToken, idToken) {
  const [entRes, userRes, geoRes] = await Promise.all([
    fetchWithTimeout(RIOT_ENTITLEMENTS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': RIOT_USER_AGENT,
      },
      body: '{}',
    }),
    fetchWithTimeout(RIOT_USERINFO_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': RIOT_USER_AGENT,
      },
    }),
    idToken
      ? fetchWithTimeout(RIOT_GEO_URL, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'User-Agent': RIOT_USER_AGENT,
          },
          body: JSON.stringify({ id_token: idToken }),
        })
      : Promise.resolve(null),
  ]);

  if (!entRes.ok) {
    const errBody = await entRes.text().catch(() => '');
    console.error(`[valorant] entitlements failed status=${entRes.status} body=${errBody.slice(0, 200)}`);
    if (entRes.status === 401) {
      throw new Error(
        `Không lấy được Entitlements Token (HTTP 401) — \`access_token\` đã hết hạn hoặc không phải từ \`client_id=riot-client\`.\n` +
          `• Hãy mở link sau trên trình duyệt đã đăng nhập Riot (khi trang báo lỗi \`localhost\` không truy cập được là bình thường, chỉ cần copy toàn bộ URL trên thanh địa chỉ có \`#access_token=...\` rồi dán vào \`/val cookies\`):\n` +
          `<${RIOT_CLIENT_AUTHORIZE_URL}>`,
      );
    }
    throw new Error(`Không lấy được Entitlements Token (HTTP ${entRes.status})`);
  }
  if (!userRes.ok) throw new Error(`Không lấy được thông tin tài khoản Riot (HTTP ${userRes.status})`);

  const entJson = await entRes.json();
  const userJson = await userRes.json();
  let region = 'ap';
  if (geoRes?.ok) {
    const geoJson = await geoRes.json();
    region = geoJson?.affinities?.live || 'ap';
  }

  return {
    entitlementsToken: entJson.entitlements_token,
    puuid: userJson.sub,
    riotId: userJson.acct ? `${userJson.acct.game_name}#${userJson.acct.tag_line}` : userJson.sub,
    region,
  };
}

async function authorizeWithSsid(url, cookieJar) {
  const res = await fetchWithTimeout(url, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Cookie: formatCookieHeader(cookieJar),
      'User-Agent': RIOT_USER_AGENT,
    },
  });

  const location = res.headers.get('location') || '';
  const cookies = extractCookies(res.headers, cookieJar);
  const tokens = parseTokensFromUri(location);

  let safeLoc = '';
  if (location) {
    try {
      const u = new URL(location);
      safeLoc = `${u.origin}${u.pathname}`;
    } catch {
      safeLoc = location.split(/[?#]/)[0].slice(0, 80);
    }
  }
  console.log(`[valorant] authorize status=${res.status} location=${safeLoc || 'none'} hasTokens=${Boolean(tokens)}`);

  return { status: res.status, safeLoc, cookies, tokens };
}

export async function loginWithSsid(discordUserId, rawSsid) {
  // Hỗ trợ dán thẳng URL redirect chứa #access_token=...
  const directTokens = parseTokensFromUri(rawSsid.trim());
  if (directTokens) {
    const details = await fetchRiotSessionDetails(directTokens.accessToken, directTokens.idToken);
    saveValorantUser(discordUserId, {
      ssid: null,
      accessToken: directTokens.accessToken,
      entitlementsToken: details.entitlementsToken,
      expiresAt: Date.now() + directTokens.expiresIn * 1000,
      puuid: details.puuid,
      riotId: details.riotId,
      region: details.region,
    });
    return details;
  }

  const cookieJar = parseCookieInput(rawSsid);
  if (!cookieJar?.ssid || cookieJar.ssid.length < 20) {
    throw new Error(
      'Giá trị không hợp lệ. Hãy dán cookie `ssid` (hoặc `ssid=...; tdid=...`) từ `auth.riotgames.com`, hoặc dán URL `#access_token=...`.',
    );
  }

  let attempt = await authorizeWithSsid(RIOT_CLIENT_AUTHORIZE_URL, cookieJar);

  if (!attempt.tokens && attempt.status !== 403 && attempt.status !== 429) {
    attempt = await authorizeWithSsid(RIOT_AUTHORIZE_URL, cookieJar);
  }

  if (attempt.status === 403 || attempt.status === 429) {
    throw new Error(
      `Riot/Cloudflare đang chặn kết nối từ IP server (HTTP ${attempt.status}). Hãy thử lại sau hoặc dùng server/IP khác.`,
    );
  }

  if (!attempt.tokens) {
    const detail = attempt.safeLoc ? ` (HTTP ${attempt.status} → ${attempt.safeLoc})` : ` (HTTP ${attempt.status})`;
    throw new Error(
      `Riot từ chối đổi cookie \`ssid\`${detail}.\n` +
        `• Riot hiện tại thường khóa \`ssid\` theo IP/thiết bị nên IP server (Render) không tự đổi được.\n` +
        `• Cách chắc chắn nhất: mở link sau trên trình duyệt đã đăng nhập Riot (trang \`localhost\` báo không truy cập được là bình thường — copy toàn bộ URL \`http://localhost/redirect#access_token=...\` trên thanh địa chỉ rồi dán vào \`/val cookies\`):\n` +
        `<${RIOT_CLIENT_AUTHORIZE_URL}>`,
    );
  }

  const { tokens, cookies } = attempt;
  const details = await fetchRiotSessionDetails(tokens.accessToken, tokens.idToken);
  const persistedCookies = Object.keys(cookies).length > 1 ? formatCookieHeader(cookies) : cookies.ssid;
  saveValorantUser(discordUserId, {
    ssid: persistedCookies,
    accessToken: tokens.accessToken,
    entitlementsToken: details.entitlementsToken,
    expiresAt: Date.now() + tokens.expiresIn * 1000,
    puuid: details.puuid,
    riotId: details.riotId,
    region: details.region,
  });

  return details;
}

export async function loginWithCredentials(discordUserId, username, password) {
  // Bước 1: Khởi tạo phiên auth lấy cookie ban đầu
  const initRes = await fetchWithTimeout(RIOT_AUTH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': RIOT_USER_AGENT,
    },
    body: JSON.stringify({
      client_id: 'play-valorant-web-prod',
      nonce: '1',
      redirect_uri: 'https://playvalorant.com/opt_in',
      response_type: 'token id_token',
      scope: 'account openid',
    }),
  });

  if (initRes.status === 403 || initRes.status === 429) {
    throw new Error(
      'Riot/Cloudflare đang chặn đăng nhập trực tiếp từ IP máy chủ. Vui lòng dùng `/val cookies` (đăng nhập trên trình duyệt để lấy cookie `ssid`).',
    );
  }

  let cookies = extractCookies(initRes.headers);

  // Bước 2: Gửi username & password (KHÔNG lưu password)
  const authRes = await fetchWithTimeout(RIOT_AUTH_URL, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': RIOT_USER_AGENT,
      Cookie: formatCookieHeader(cookies),
    },
    body: JSON.stringify({
      type: 'auth',
      username,
      password,
      remember: true,
    }),
  });

  if (authRes.status === 403) {
    throw new Error(
      'Riot yêu cầu xác thực bảo mật (hCaptcha/Cloudflare) nên không đăng nhập thẳng bằng user/pass được. Hãy dùng `/val cookies` để đăng nhập an toàn!',
    );
  }

  cookies = extractCookies(authRes.headers, cookies);
  const data = await authRes.json().catch(() => null);

  if (!data) {
    throw new Error(`Phản hồi không hợp lệ từ Riot Auth (HTTP ${authRes.status}).`);
  }

  return await processAuthResponse(discordUserId, data, cookies);
}

export async function submit2FACode(discordUserId, code) {
  const pending = pending2FA.get(discordUserId);
  if (!pending || pending.expiresAt < Date.now()) {
    pending2FA.delete(discordUserId);
    throw new Error('Không có phiên chờ 2FA hoặc phiên đã hết hạn. Hãy chạy lại `/val login`.');
  }

  const res = await fetchWithTimeout(RIOT_AUTH_URL, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': RIOT_USER_AGENT,
      Cookie: formatCookieHeader(pending.cookies),
    },
    body: JSON.stringify({
      type: 'multifactor',
      code: code.trim(),
      rememberDevice: true,
    }),
  });

  const cookies = extractCookies(res.headers, pending.cookies);
  const data = await res.json().catch(() => null);
  if (!data) {
    throw new Error(`Lỗi khi gửi mã 2FA (HTTP ${res.status}).`);
  }

  if (data.error === 'multifactor_attempt_failed') {
    throw new Error('Mã 2FA không đúng. Hãy kiểm tra lại email và nhập lại bằng `/val 2fa`.');
  }

  pending2FA.delete(discordUserId);
  return await processAuthResponse(discordUserId, data, cookies);
}

async function processAuthResponse(discordUserId, data, cookies) {
  if (data.error === 'auth_failure') {
    throw new Error('Sai tên đăng nhập hoặc mật khẩu Riot.');
  }
  if (data.error === 'rate_limited') {
    throw new Error('Bạn đã thử đăng nhập quá nhiều lần. Hãy đợi một lát hoặc dùng `/val cookies`.');
  }
  if (data.type === 'auth' && data.error) {
    throw new Error(`Riot từ chối đăng nhập (${data.error}). Hãy thử dùng \`/val cookies\`.`);
  }

  if (data.type === 'multifactor') {
    const emailHint = data.multifactor?.email || 'email của bạn';
    pending2FA.set(discordUserId, {
      cookies,
      emailHint,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });
    return {
      status: '2fa_required',
      emailHint,
    };
  }

  if (data.type === 'response' && data.response?.parameters?.uri) {
    const tokens = parseTokensFromUri(data.response.parameters.uri);
    if (!tokens) {
      throw new Error('Đăng nhập thành công nhưng không tách được access_token từ Riot.');
    }
    const details = await fetchRiotSessionDetails(tokens.accessToken, tokens.idToken);
    saveValorantUser(discordUserId, {
      ssid: cookies.ssid || null,
      accessToken: tokens.accessToken,
      entitlementsToken: details.entitlementsToken,
      expiresAt: Date.now() + tokens.expiresIn * 1000,
      puuid: details.puuid,
      riotId: details.riotId,
      region: details.region,
    });
    return {
      status: 'ok',
      ...details,
    };
  }

  throw new Error(
    'Riot yêu cầu xác thực hCaptcha hoặc bước bảo mật bổ sung. Hãy đăng nhập trên trình duyệt `account.riotgames.com` rồi dùng `/val cookies`!',
  );
}

function saveValorantUser(discordUserId, session) {
  const u = getUser(discordUserId);
  u.valorant = {
    puuid: session.puuid,
    riotId: session.riotId,
    region: session.region,
    ssidEnc: session.ssid ? encryptText(session.ssid) : u.valorant?.ssidEnc || null,
    accessTokenEnc: encryptText(session.accessToken),
    entitlementsTokenEnc: encryptText(session.entitlementsToken),
    expiresAt: session.expiresAt,
    updatedAt: Date.now(),
  };
  save();
}

export function forgetValorantUser(discordUserId) {
  const u = getUser(discordUserId);
  if (!u.valorant) return false;
  delete u.valorant;
  pending2FA.delete(discordUserId);
  save();
  return true;
}

export function getValorantStatus(discordUserId) {
  const u = getUser(discordUserId);
  return u.valorant || null;
}

// ---------------- Daily Store Fetcher ----------------
async function ensureValidTokens(discordUserId) {
  const u = getUser(discordUserId);
  const val = u.valorant;
  if (!val?.puuid) {
    throw new Error('Bạn chưa liên kết tài khoản Valorant. Dùng `/val login` hoặc `/val cookies` trước.');
  }

  let accessToken = decryptText(val.accessTokenEnc);
  let entitlementsToken = decryptText(val.entitlementsTokenEnc);
  const ssid = decryptText(val.ssidEnc);

  // Nếu token còn hạn (> 2 phút), dùng luôn
  if (accessToken && entitlementsToken && val.expiresAt && val.expiresAt - Date.now() > 2 * 60 * 1000) {
    return {
      puuid: val.puuid,
      riotId: val.riotId,
      region: val.region || 'ap',
      accessToken,
      entitlementsToken,
    };
  }

  // Hết hạn -> dùng ssid để tự làm mới
  if (!ssid) {
    throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại bằng `/val login` hoặc `/val cookies`.');
  }

  const refreshed = await loginWithSsid(discordUserId, ssid);
  const updated = getUser(discordUserId).valorant;
  return {
    puuid: refreshed.puuid,
    riotId: refreshed.riotId,
    region: refreshed.region,
    accessToken: decryptText(updated.accessTokenEnc),
    entitlementsToken: decryptText(updated.entitlementsTokenEnc),
  };
}

export async function fetchDailyStore(discordUserId) {
  await ensureValorantMetadata();
  let creds = await ensureValidTokens(discordUserId);

  const callStore = async (c) =>
    fetchWithTimeout(`https://pd.${c.region}.a.pvp.net/store/v3/storefront/${c.puuid}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${c.accessToken}`,
        'X-Riot-Entitlements-JWT': c.entitlementsToken,
        'X-Riot-ClientVersion': cachedClientVersion,
        'X-Riot-ClientPlatform': CLIENT_PLATFORM,
        'Content-Type': 'application/json',
        'User-Agent': RIOT_USER_AGENT,
      },
      body: '{}',
    });

  let res = await callStore(creds);

  // Nếu token bị thu hồi sớm (401), thử refresh bằng ssid một lần
  if (res.status === 401) {
    const val = getUser(discordUserId).valorant;
    const ssid = decryptText(val?.ssidEnc);
    if (ssid) {
      await loginWithSsid(discordUserId, ssid);
      creds = await ensureValidTokens(discordUserId);
      res = await callStore(creds);
    }
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Không lấy được Store từ Riot (HTTP ${res.status})${body ? `: ${body.slice(0, 120)}` : ''}`);
  }

  const data = await res.json();
  const panel = data.SkinsPanelLayout;
  if (!panel?.SingleItemOffers) {
    throw new Error('Dữ liệu Store trả về không hợp lệ hoặc thiếu SkinsPanelLayout.');
  }

  const offerPrices = new Map();
  for (const offer of panel.SingleItemStoreOffers || []) {
    const vp = offer.Cost?.[VP_CURRENCY_ID];
    if (offer.OfferID && typeof vp === 'number') {
      offerPrices.set(offer.OfferID, vp);
    }
  }

  const items = panel.SingleItemOffers.map((uuid) => {
    const meta = skinLevelMap.get(uuid);
    const price = offerPrices.get(uuid) ?? null;
    return {
      uuid,
      name: meta?.displayName || `Unknown Skin (${uuid.slice(0, 8)})`,
      icon: meta?.displayIcon || null,
      tierName: meta?.tierName || 'Select',
      tierColor: meta?.tierColor ?? 0xfa4454,
      tierEmoji: meta?.tierEmoji ?? '🔫',
      price,
    };
  });

  const remainingSeconds = Number(panel.SingleItemOffersRemainingDurationInSeconds || 0);
  const resetTimestamp = Math.floor(Date.now() / 1000) + remainingSeconds;

  return {
    riotId: creds.riotId,
    region: creds.region,
    resetTimestamp,
    items,
  };
}

export function buildStoreEmbeds(store) {
  const headerEmbed = new EmbedBuilder()
    .setTitle(`🛒 Valorant Daily Store — ${store.riotId}`)
    .setColor(0xfa4454)
    .setDescription(
      `🌍 Khu vực: **${store.region.toUpperCase()}**\n⏰ Làm mới sau: <t:${store.resetTimestamp}:R> (<t:${store.resetTimestamp}:t>)`,
    )
    .setTimestamp();

  const itemEmbeds = store.items.map((item) => {
    const priceText = item.price !== null ? `**${item.price.toLocaleString('en-US')} VP**` : '*(Không rõ giá)*';
    const embed = new EmbedBuilder()
      .setTitle(`${item.tierEmoji} ${item.name}`)
      .setColor(item.tierColor)
      .setDescription(`💎 Giá: ${priceText} • Bậc: **${item.tierName}**`);
    if (item.icon) {
      embed.setThumbnail(item.icon);
    }
    return embed;
  });

  return [headerEmbed, ...itemEmbeds];
}
