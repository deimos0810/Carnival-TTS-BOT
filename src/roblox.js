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
export const ROBLOX_ICON_URL = 'https://images.rbxcdn.com/2b3c52e6521c311e51480b5711204859.png';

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

function addTimeField(embed, timestamp, dateStr, label = '⏰ Thời Gian Triển Khai') {
  if (timestamp) {
    embed.addFields({
      name: label,
      value: `<t:${timestamp}:F>\n(<t:${timestamp}:R>)`,
      inline: true,
    });
  } else if (dateStr) {
    embed.addFields({
      name: '📅 Ngày Cập Nhật (UTC)',
      value: `\`${dateStr}\``,
      inline: true,
    });
  }
}

function buildLinkRow(primaryUrl, primaryLabel = 'Tải bản này (RDD)') {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel(primaryLabel)
      .setURL(primaryUrl)
      .setStyle(ButtonStyle.Link)
      .setEmoji('📥'),
    new ButtonBuilder()
      .setLabel('Trang Chủ WEAO')
      .setURL('https://weao.xyz')
      .setStyle(ButtonStyle.Link)
      .setEmoji('🌐'),
    new ButtonBuilder()
      .setLabel('API Docs')
      .setURL('https://docs.weao.xyz')
      .setStyle(ButtonStyle.Link)
      .setEmoji('📖'),
  );
}

/**
 * Tạo Embed và Button thông báo cập nhật Roblox Windows
 */
export function buildRobloxEmbed({ current, past, future = null, isUpdate = false, updateType = null, isTest = false }) {
  const resolvedType = updateType || (isUpdate ? 'current' : null);

  if (resolvedType === 'future' && future?.Windows) {
    const futureVersion = future.Windows;
    const futureBuild = future.WindowsResponse?.version || 'N/A';
    const futureTimestamp = future.WindowsResponse?.timestamp;
    const futureRddUrl = buildRddUrl(futureVersion);
    const currentWinVersion = current?.Windows || null;
    const currentWinBuild = current?.WindowsResponse?.version || null;

    const embed = new EmbedBuilder()
      .setTitle('🔮 PHÁT HIỆN BẢN CẬP NHẬT ROBLOX PC SẮP TỚI (FUTURE)!')
      .setDescription(
        'Hệ thống vừa phát hiện một phiên bản **Roblox Windows PC sắp phát hành (Future Update)** trên máy chủ Roblox trước khi đẩy lên Live.',
      )
      .setColor(0xf59e0b)
      .setThumbnail(ROBLOX_ICON_URL)
      .addFields(
        {
          name: '🔮 Phiên Bản Future Mới',
          value: `\`${futureVersion}\``,
          inline: false,
        },
        {
          name: '🔢 Số Hiệu Bản Dựng (Build)',
          value: `\`${futureBuild}\``,
          inline: true,
        },
      );

    if (currentWinVersion) {
      embed.addFields({
        name: '🖥️ Phiên Bản Live Hiện Tại',
        value: `\`${currentWinVersion}\`${currentWinBuild ? ` (${currentWinBuild})` : ''}`,
        inline: true,
      });
    }

    addTimeField(embed, futureTimestamp, future.WindowsDate, '⏰ Thời Gian Phát Hiện');

    let downloadText = `• [Tải bản Future này qua RDD](${futureRddUrl})`;
    if (currentWinVersion) {
      downloadText += `\n• [Tải bản Live hiện tại qua RDD](${buildRddUrl(currentWinVersion)})`;
    }
    downloadText += '\n• [Mở trang theo dõi WEAO Tracker](https://weao.xyz)';

    embed
      .addFields({
        name: '📦 Tải Bộ Cài Đặt (Future & Live)',
        value: downloadText,
        inline: false,
      })
      .setFooter({
        text: 'WEAO Roblox Tracker • Tự động thông báo khi có update (Live & Future)',
        iconURL: ROBLOX_ICON_URL,
      })
      .setTimestamp();

    return { embeds: [embed], components: [buildLinkRow(futureRddUrl, 'Tải bản Future (RDD)')] };
  }

  if (!current?.Windows) {
    return {
      embeds: [
        new EmbedBuilder()
          .setTitle('⚠️ Không thể lấy thông tin phiên bản Roblox')
          .setDescription('WEAO API tạm thời không phản hồi hoặc đang bảo trì. Vui lòng thử lại sau.')
          .setColor(0xe02424)
          .setTimestamp(),
      ],
      components: [],
    };
  }

  const winVersion = current.Windows;
  const winBuild = current.WindowsResponse?.version || 'N/A';
  const winTimestamp = current.WindowsResponse?.timestamp;
  const pastWinVersion = past?.Windows || null;
  const pastWinBuild = past?.WindowsResponse?.version || null;
  const hasDistinctFuture = Boolean(future?.Windows && future.Windows !== winVersion);

  let title = 'ℹ️ Thông Tin Phiên Bản Roblox PC (Windows)';
  let color = 0x00a2ff; // Roblox Blue
  let description = 'Dữ liệu phiên bản được cập nhật trực tiếp từ hệ thống **WEAO API Tracker**.';

  if (isTest) {
    title = '🧪 [TEST] Thông Báo Cập Nhật Roblox PC (Windows)';
    color = 0xf59e0b; // Amber
    description = 'Đây là tin nhắn kiểm tra cấu hình kênh thông báo tự động trên server của bạn.';
  } else if (resolvedType === 'current') {
    title = '🚀 PHÁT HIỆN BẢN CẬP NHẬT ROBLOX PC MỚI!';
    color = 0x10b981; // Green
    description = 'Roblox Client trên nền tảng **Windows PC** vừa được cập nhật lên phiên bản mới nhất!';
  }

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(description)
    .setColor(color)
    .setThumbnail(ROBLOX_ICON_URL)
    .addFields(
      {
        name: '🖥️ Phiên Bản Windows Mới Nhất',
        value: `\`${winVersion}\``,
        inline: false,
      },
      {
        name: '🔢 Số Hiệu Bản Dựng (Build)',
        value: `\`${winBuild}\``,
        inline: true,
      },
    );

  if (pastWinVersion) {
    embed.addFields({
      name: '⏪ Phiên Bản Trước Đó',
      value: `\`${pastWinVersion}\`${pastWinBuild ? ` (${pastWinBuild})` : ''}`,
      inline: true,
    });
  }

  addTimeField(embed, winTimestamp, current.WindowsDate);

  if (hasDistinctFuture && resolvedType !== 'current') {
    const futureBuild = future.WindowsResponse?.version;
    const futureTimestamp = future.WindowsResponse?.timestamp;
    const futureMeta = [
      futureBuild ? `(${futureBuild})` : null,
      futureTimestamp ? `• <t:${futureTimestamp}:R>` : null,
    ]
      .filter(Boolean)
      .join(' ');
    embed.addFields({
      name: '🔮 Bản Cập Nhật Sắp Tới (Future)',
      value: `\`${future.Windows}\`${futureMeta ? ` ${futureMeta}` : ''}\n• [Tải bản Future qua RDD](${buildRddUrl(future.Windows)})`,
      inline: false,
    });
  }

  // Tải về qua RDD (Roblox Deployment Downloader)
  const currentRddUrl = buildRddUrl(winVersion);
  let downloadText = `• [Tải phiên bản mới này qua RDD](${currentRddUrl})`;

  if (pastWinVersion) {
    downloadText += `\n• [Tải bản cũ (Downgrade) qua RDD](${buildRddUrl(pastWinVersion)})`;
  }
  downloadText += '\n• [Mở trang theo dõi WEAO Tracker](https://weao.xyz)';

  embed.addFields({
    name: '📦 Tải Bộ Cài Đặt (Deployment & Downgrade)',
    value: downloadText,
    inline: false,
  });

  embed
    .setFooter({
      text: 'WEAO Roblox Tracker • Tự động thông báo khi có update (Live & Future)',
      iconURL: ROBLOX_ICON_URL,
    })
    .setTimestamp();

  return { embeds: [embed], components: [buildLinkRow(currentRddUrl)] };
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

