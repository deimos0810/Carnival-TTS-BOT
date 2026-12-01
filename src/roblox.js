import {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
} from 'discord.js';
import { state, getGuild, save, flushNow } from './store.js';

export const WEAO_BASE_URL = 'https://weao.xyz/api';
export const WEAO_USER_AGENT = 'WEAO-3PService';
export const ROBLOX_ICON_URL = 'https://images.rbxcdn.com/c69b74f49e785df33b732273fad9dbe0.png';

let isChecking = false;

/**
 * Lấy thông tin phiên bản Roblox từ WEAO API
 */
export async function fetchRobloxVersions(timeoutMs = 8000) {
  const headers = { 'User-Agent': WEAO_USER_AGENT };

  const fetchWithTimeout = async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  };

  const [current, past, future] = await Promise.allSettled([
    fetchWithTimeout(`${WEAO_BASE_URL}/versions/current`),
    fetchWithTimeout(`${WEAO_BASE_URL}/versions/past`),
    fetchWithTimeout(`${WEAO_BASE_URL}/versions/future`),
  ]);

  return {
    current: current.status === 'fulfilled' ? current.value : null,
    past: past.status === 'fulfilled' ? past.value : null,
    future: future.status === 'fulfilled' ? future.value : null,
    error: current.status === 'rejected' ? current.reason?.message : null,
    futureError: future.status === 'rejected' ? future.reason?.message : null,
  };
}

function buildRddUrl(version) {
  return `https://rdd.weao.gg/?channel=LIVE&binaryType=WindowsPlayer&version=${version}`;
}

function formatDateValue(timestamp, dateStr) {
  if (timestamp) return `<t:${timestamp}:F>\n(<t:${timestamp}:R>)`;
  return dateStr ? `\`${dateStr}\`` : 'N/A';
}

function buildLinkRow(primaryUrl) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('Tải xuống (RDD)')
      .setURL(primaryUrl)
      .setStyle(ButtonStyle.Link),
    new ButtonBuilder()
      .setLabel('WEAO Tracker')
      .setURL('https://weao.xyz')
      .setStyle(ButtonStyle.Link),
  );
}

/**
 * Tạo Embed và Button thông báo cập nhật Roblox Windows (gọn nhẹ, ưu tiên bản mới nhất)
 */
export function buildRobloxEmbed({ current, past, future = null, isUpdate = false, updateType = null, isTest = false }) {
  const resolvedType = updateType || (isUpdate ? 'current' : null);
  const hasNewerFuture = Boolean(future?.Windows && future.Windows !== current?.Windows);
  const showFutureAsPrimary = resolvedType === 'future' ? Boolean(future?.Windows) : resolvedType !== 'current' && hasNewerFuture;
  const target = showFutureAsPrimary ? future : current;

  if (!target?.Windows) {
    return {
      embeds: [
        new EmbedBuilder()
          .setTitle('⚠️ Không thể lấy thông tin phiên bản Roblox')
          .setDescription('WEAO API tạm thời không phản hồi. Vui lòng thử lại sau.')
          .setColor(0xe02424)
          .setTimestamp(),
      ],
      components: [],
    };
  }

  const versionHash = target.Windows;
  const buildVer = target.WindowsResponse?.version;
  const timestamp = target.WindowsResponse?.timestamp;
  const rddUrl = buildRddUrl(versionHash);
  const olderVersion = showFutureAsPrimary ? current?.Windows : past?.Windows;
  const olderLabel = showFutureAsPrimary ? 'Live' : 'Bản cũ';

  let title = 'Thông tin phiên bản Roblox';
  let color = 0x00a2ff;
  let description = showFutureAsPrimary
    ? 'Bản cập nhật sắp tới (Future) mới nhất từ **WEAO API**.'
    : 'Phiên bản Live mới nhất từ **WEAO API**.';

  if (isTest) {
    title = '🧪 [TEST] Thông báo cập nhật Roblox';
    color = 0xf59e0b;
    description = 'Tin nhắn kiểm tra cấu hình kênh thông báo.';
  } else if (resolvedType === 'future') {
    title = 'Phát hiện bản cập nhật Roblox sắp tới!';
    color = 0xea580c;
    description = 'Đây là bản cập nhật sắp tới (Future), chưa áp dụng lên Live.';
  } else if (resolvedType === 'current') {
    title = 'Roblox vừa có bản cập nhật mới!';
    color = 0x10b981;
    description = 'Phiên bản Windows PC mới đã được đẩy lên Live.';
  }

  const platformTag = showFutureAsPrimary ? 'Future' : 'Live';
  const platformValue = buildVer ? `Windows (\`${buildVer}\`) • ${platformTag}` : `Windows • ${platformTag}`;

  let downloadValue = `[Nhấn để tải (RDD)](${rddUrl})`;
  if (olderVersion) {
    downloadValue += ` • [${olderLabel}](${buildRddUrl(olderVersion)})`;
  }

  const footerText = olderVersion ? `WEAO Tracker • ${olderLabel}: ${olderVersion}` : 'WEAO Tracker';

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(description)
    .setColor(color)
    .setThumbnail(ROBLOX_ICON_URL)
    .addFields(
      { name: 'Platform', value: platformValue },
      { name: 'Version Hash', value: `\`${versionHash}\`` },
      { name: 'Date', value: formatDateValue(timestamp, target.WindowsDate) },
      { name: 'Download', value: downloadValue },
    )
    .setFooter({ text: footerText })
    .setTimestamp();

  return { embeds: [embed], components: [buildLinkRow(rddUrl)] };
}

/**
 * Gửi thông báo đến 1 server cụ thể hoặc toàn bộ các server đã cấu hình kênh
 */
export async function sendRobloxNotification(
  client,
  { current, past, future = null, isUpdate = false, updateType = null, isTest = false, targetGuildId = null },
) {
  const payload = buildRobloxEmbed({ current, past, future, isUpdate, updateType, isTest });
  let sentCount = 0;

  const targetGuilds = targetGuildId
    ? [client.guilds.cache.get(targetGuildId)].filter(Boolean)
    : Array.from(client.guilds.cache.values());

  for (const guild of targetGuilds) {
    try {
      const cfg = getGuild(guild.id);
      if (!cfg.robloxChannelId) continue;

      const channel =
        guild.channels.cache.get(cfg.robloxChannelId) ||
        (await guild.channels.fetch(cfg.robloxChannelId).catch(() => null));

      if (!channel) continue;

      const me = guild.members.me || (await guild.members.fetchMe().catch(() => null));
      const permissions = me ? channel.permissionsFor(me) : null;
      if (!permissions || !permissions.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
        console.warn(`[roblox] Thiếu quyền gửi tin nhắn/embed tại kênh ${channel.name} (${guild.name})`);
        continue;
      }

      let content = null;
      if (cfg.robloxRolePingId) {
        const isEveryone = cfg.robloxRolePingId === 'everyone' || cfg.robloxRolePingId === guild.id;
        content = isEveryone ? '@everyone' : `<@&${cfg.robloxRolePingId}>`;
      }

      await channel.send({
        content: content || undefined,
        ...payload,
      });

      sentCount++;
    } catch (e) {
      console.warn(`[roblox] Không thể gửi thông báo tới guild ${guild.name} (${guild.id}):`, e.message);
    }
  }

  return sentCount;
}

/**
 * Quét định kỳ kiểm tra có bản cập nhật mới (Live hoặc Future) hay không
 */
export async function checkRobloxUpdate(client) {
  if (isChecking) return;
  if (!client?.isReady?.()) return;

  isChecking = true;
  try {
    const { current, past, future, error, futureError } = await fetchRobloxVersions();
    if (error || !current?.Windows) {
      if (error) console.warn('[roblox] Lỗi khi gọi WEAO API (current):', error);
      return;
    }
    if (futureError) {
      console.warn('[roblox] Lỗi khi gọi WEAO API (future):', futureError);
    }

    state.roblox ??= {
      lastWindowsVersion: null,
      lastWindowsDate: null,
      lastUpdated: null,
      lastFutureWindowsVersion: null,
      lastFutureWindowsDate: null,
      lastFutureUpdated: null,
      lastCheck: null,
    };

    const latestVersion = current.Windows;
    const latestDate = current.WindowsDate;
    const latestTimestamp = current.WindowsResponse?.timestamp || null;
    const futureVersion = future?.Windows || null;
    const futureDate = future?.WindowsDate || null;
    const futureTimestamp = future?.WindowsResponse?.timestamp || null;

    // Lần chạy đầu tiên: chỉ lưu lại baseline hiện tại, không spam thông báo
    if (!state.roblox.lastWindowsVersion) {
      state.roblox.lastWindowsVersion = latestVersion;
      state.roblox.lastWindowsDate = latestDate;
      state.roblox.lastUpdated = latestTimestamp;
      if (futureVersion && futureVersion !== latestVersion) {
        state.roblox.lastFutureWindowsVersion = futureVersion;
        state.roblox.lastFutureWindowsDate = futureDate;
        state.roblox.lastFutureUpdated = futureTimestamp;
      }
      state.roblox.lastCheck = Date.now();
      await flushNow();
      console.log(`[roblox] Khởi tạo baseline phiên bản Roblox Windows: ${latestVersion} (${latestDate})`);
      return;
    }

    let changed = false;

    // 1. Kiểm tra bản cập nhật Live (current)
    if (latestVersion !== state.roblox.lastWindowsVersion) {
      const oldVersion = state.roblox.lastWindowsVersion;
      console.log(`[roblox] 🔔 PHÁT HIỆN CẬP NHẬT ROBLOX LIVE MỚI: ${oldVersion} ➜ ${latestVersion}`);

      const sent = await sendRobloxNotification(client, {
        current,
        past: past || { Windows: oldVersion },
        future,
        isUpdate: true,
        updateType: 'current',
        isTest: false,
      });

      console.log(`[roblox] Đã gửi thông báo cập nhật Roblox Live tới ${sent} kênh server!`);

      state.roblox.lastWindowsVersion = latestVersion;
      state.roblox.lastWindowsDate = latestDate;
      state.roblox.lastUpdated = latestTimestamp;
      changed = true;
    }

    // 2. Kiểm tra bản cập nhật sắp tới (future) nếu khác bản Live hiện tại
    if (futureVersion && futureVersion !== latestVersion && futureVersion !== state.roblox.lastFutureWindowsVersion) {
      const oldFuture = state.roblox.lastFutureWindowsVersion;
      console.log(`[roblox] 🔮 PHÁT HIỆN CẬP NHẬT ROBLOX FUTURE MỚI: ${oldFuture || 'none'} ➜ ${futureVersion}`);

      const sent = await sendRobloxNotification(client, {
        current,
        past,
        future,
        isUpdate: true,
        updateType: 'future',
        isTest: false,
      });

      console.log(`[roblox] Đã gửi thông báo cập nhật Roblox Future tới ${sent} kênh server!`);

      state.roblox.lastFutureWindowsVersion = futureVersion;
      state.roblox.lastFutureWindowsDate = futureDate;
      state.roblox.lastFutureUpdated = futureTimestamp;
      changed = true;
    }

    state.roblox.lastCheck = Date.now();
    if (changed) {
      await flushNow();
    }
  } catch (e) {
    console.error('[roblox] Lỗi trong tiến trình kiểm tra cập nhật:', e.message);
  } finally {
    isChecking = false;
  }
}

