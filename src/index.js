import 'dotenv/config';
import {
  Client,
  GatewayIntentBits,
  Events,
  PermissionFlagsBits,
  EmbedBuilder,
  MessageFlags,
} from 'discord.js';
import { startServer } from './server.js';
import { initStore, getGuild, getUser, save, flushNow, state } from './store.js';
import { commandData, voiceChoices } from './commands.js';
import { getSession, joinChannel, leave, sessionCount } from './voice.js';
import { detectLang, LANGS, BUILTIN_DICT, engineName, DEFAULT_VOICE_ID } from './tts.js';
import {
  findValue,
  searchValues,
  allValues,
  valueEmbed,
  valueSpeech,
  syncValues,
  CATEGORIES,
  SHEET_URL,
} from './values.js';
import {
  parseTradeItems,
  evaluateTrade,
  tradeEmbed,
  tradeSpeech,
  handleTradeAutocomplete,
  tradeActionRow,
  tradeSessions,
  handleTradeButton,
  handleTradeSelectMenu,
  handleTradeModalSubmit,
} from './trade.js';
import {
  fetchRobloxVersions,
  buildRobloxEmbed,
  sendRobloxNotification,
  checkRobloxUpdate,
  ROBLOX_ICON_URL,
} from './roblox.js';
import {
  loginWithCredentials,
  loginWithSsid,
  submit2FACode,
  fetchDailyStore,
  buildStoreEmbeds,
  forgetValorantUser,
  getValorantStatus,
} from './valorant.js';
import {
  getStatData,
  buildCategoryPrompt,
  buildStatDetailEmbed,
  handleStatSelectMenu,
  handleStatButton,
  handleStatAutocomplete,
} from './stats.js';

if (!process.env.DISCORD_TOKEN) {
  console.error('Thiếu DISCORD_TOKEN trong biến môi trường!');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
  rest: {
    timeout: 15_000,
    rejectOnRateLimit: (info) => info.global || info.timeToReset > 15_000,
  },
});

const FATAL_WS_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
let hasLoggedInOnce = false;
let lastReadyAt = Date.now();
let loginAttempt = 0;
let lastLoginError = null;

client.on(Events.Error, (e) => console.error('[discord:error]', e));
client.on(Events.Warn, (w) => console.warn('[discord:warn]', w));
client.on(Events.ShardReady, (id) => {
  lastReadyAt = Date.now();
  console.log(`[discord:shardReady #${id}]`);
});
client.on(Events.ShardResume, (id, replayed) => {
  lastReadyAt = Date.now();
  console.log(`[discord:shardResume #${id}] replayed=${replayed}`);
});
client.on(Events.ShardReconnecting, (id) => {
  console.warn(`[discord:shardReconnecting #${id}] Đang kết nối lại Gateway...`);
});
client.on(Events.ShardError, (e, id) => console.error(`[discord:shardError #${id}]`, e));
client.on(Events.ShardDisconnect, (ev, id) => {
  console.warn(`[discord:shardDisconnect #${id}] code=${ev.code} reason=${ev.reason || 'none'}`);
  if (FATAL_WS_CLOSE_CODES.has(ev.code)) {
    console.error(`[discord] Mã đóng kết nối nghiêm trọng (${ev.code}), thoát để Render khởi động lại.`);
    process.exit(1);
  }
});
client.on(Events.Invalidated, async () => {
  console.error('[discord] Phiên Gateway bị vô hiệu hóa (Invalidated), đang lưu dữ liệu và khởi động lại...');
  await flushNow().catch(() => {});
  process.exit(1);
});
client.rest.on('rateLimited', (info) =>
  console.warn(
    `[discord:rateLimited] route=${info.route} retryAfter=${info.retryAfter}ms global=${info.global}`,
  ),
);

const httpServer = startServer(() => ({
  bot: client.user?.tag ?? null,
  ready: client.isReady(),
  wsStatus: client.ws.status,
  wsPing: Number.isFinite(client.ws.ping) ? Math.round(client.ws.ping) : null,
  loginAttempt,
  lastLoginError,
  guilds: client.guilds.cache.size,
  voice: sessionCount(),
  engine: engineName(),
  items: Object.keys(state.values || {}).length,
  lastSync: state.lastSync,
  robloxVersion: state.roblox?.lastWindowsVersion ?? null,
  robloxFutureVersion: state.roblox?.lastFutureWindowsVersion ?? null,
}));

// ---------------- Helpers ----------------
const ephemeral = MessageFlags.Ephemeral;
const isAdmin = (member) => member?.permissions?.has(PermissionFlagsBits.ManageGuild);
const isOwner = (userId) => process.env.BOT_OWNER_ID && userId === process.env.BOT_OWNER_ID;
const hasTTSRole = (member, cfg) => cfg.roleIds.some((r) => member.roles.cache.has(r));

function resolveLang(userId, cfg, text) {
  const pref = getUser(userId).lang || cfg.defaultLang;
  return pref === 'auto' ? detectLang(text) : pref;
}

function cleanMessage(msg, maxLength) {
  let t = msg.cleanContent
    .replace(/```[\s\S]*?```/g, ' code ')
    .replace(/<a?:(\w+):\d+>/g, '$1')
    .replace(/<t:\d+(:\w)?>/g, '')
    .replace(/https?:\/\/\S+/gi, ' link ')
    .replace(/\|\|[\s\S]*?\|\|/g, ' spoiler ')
    .replace(/[*_~`>#|@]/g, '')
    .replace(/(.)\1{4,}/g, '$1$1$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > maxLength) t = t.slice(0, maxLength);
  return t;
}

let syncInterval = null;
let robloxInterval = null;

async function registerCommands(c) {
  for (const guild of c.guilds.cache.values()) {
    try {
      await guild.commands.set(commandData);
      console.log(`[bot] Đã đăng ký lệnh cho server: ${guild.name} (${guild.id})`);
    } catch (e) {
      console.warn(`[bot] Không thể đăng ký lệnh cho ${guild.name}:`, e.message);
    }
  }
  await c.application.commands
    .set(commandData)
    .catch((e) => console.warn('[bot] Lỗi đăng ký global:', e.message));
}

// ---------------- Ready & Guild Events ----------------
client.once(Events.ClientReady, (c) => {
  lastReadyAt = Date.now();
  console.log(`[bot] Đăng nhập: ${c.user.tag} | ${c.guilds.cache.size} server`);

  // Đăng ký slash command chạy nền để không chặn các tác vụ khởi động khác
  void registerCommands(c);

  // Đồng bộ dữ liệu mới nhất từ Google Sheet khi bot vừa khởi động
  syncValues()
    .then((n) => console.log(`[values] Đã đồng bộ ${n} items từ Google Sheet lúc khởi động!`))
    .catch((e) => console.warn('[values] Chưa tải được sheet mới, đang dùng seed data:', e.message));

  // Tự động kiểm tra và cập nhật lại từ Google Sheet mỗi 30 phút một lần
  if (!syncInterval) {
    syncInterval = setInterval(() => {
      syncValues()
        .then((n) => console.log(`[values] [Auto-Sync] Cập nhật thành công ${n} items từ Google Sheet!`))
        .catch((e) => console.warn('[values] [Auto-Sync] Lỗi:', e.message));
    }, 30 * 60 * 1000);
  }

  // Khởi động trình theo dõi phiên bản Roblox PC Windows (WEAO API)
  checkRobloxUpdate(c).catch((e) => console.warn('[roblox] Lỗi kiểm tra lúc khởi động:', e.message));

  // Tự động kiểm tra bản cập nhật Roblox mỗi 3 phút
  if (!robloxInterval) {
    robloxInterval = setInterval(() => {
      checkRobloxUpdate(client).catch((e) => console.warn('[roblox] Lỗi tự động kiểm tra:', e.message));
    }, 3 * 60 * 1000);
  }
});

// Tự động đăng ký slash command ngay khi bot được mời vào server mới
client.on(Events.GuildCreate, async (guild) => {
  try {
    await guild.commands.set(commandData);
    console.log(`[bot] Đã vào server mới và đăng ký lệnh: ${guild.name} (${guild.id})`);
    getGuild(guild.id);
    await flushNow();
  } catch (e) {
    console.warn(`[bot] Không thể đăng ký command cho server mới ${guild.name}:`, e.message);
  }
});

// ---------------- Đọc tin nhắn (TTS) ----------------
client.on(Events.MessageCreate, async (msg) => {
  try {
    if (!msg.inGuild() || msg.author.bot || msg.system) return;
    const cfg = getGuild(msg.guild.id);
    if (!cfg.enabled || cfg.roleIds.length === 0) return;
    if (cfg.ignorePrefix && msg.content.startsWith(cfg.ignorePrefix)) return;

    const member = msg.member ?? (await msg.guild.members.fetch(msg.author.id).catch(() => null));
    if (!member || !hasTTSRole(member, cfg)) return;

    const userVC = member.voice.channel;
    if (!userVC) return;

    let session = getSession(msg.guild.id);
    const allowedChannel = cfg.channelIds.includes(msg.channel.id) || msg.channel.id === userVC.id;
    if (!allowedChannel) return;

    if (!session) {
      if (!cfg.autoJoin || !userVC.joinable) return;
      session = await joinChannel(userVC);
    } else if (session.channelId !== userVC.id) {
      return;
    }

    let text = cleanMessage(msg, cfg.maxLength);
    const lang = resolveLang(msg.author.id, cfg, text);
    if (!text) {
      if (msg.attachments.size) text = lang === 'vi' ? 'đã gửi một tệp đính kèm' : 'sent an attachment';
      else if (msg.stickers.size) text = lang === 'vi' ? 'đã gửi một sticker' : 'sent a sticker';
      else return;
    }
    if (cfg.sayName) text = `${member.displayName} ${lang === 'vi' ? 'nói' : 'said'}: ${text}`;
    const u = getUser(msg.author.id);
    session.enqueue(text, lang, u.voiceId, u.engine, u.ttsMode);
  } catch (e) {
    console.error('[msg] Lỗi:', e.message);
  }
});

// Tự rời khi voice không còn người
client.on(Events.VoiceStateUpdate, (oldState) => {
  const session = getSession(oldState.guild.id);
  if (!session) return;
  const channel = oldState.guild.channels.cache.get(session.channelId);
  if (!channel || channel.members.filter((m) => !m.user.bot).size === 0) leave(oldState.guild.id);
});

// ---------------- Slash commands ----------------
client.on(Events.InteractionCreate, async (i) => {
  try {
    if (i.isAutocomplete()) {
      if (i.commandName === 'stat') return await handleStatAutocomplete(i);
      return await handleAutocomplete(i);
    }
    if (i.isButton()) {
      if (i.customId.startsWith('stat_')) return await handleStatButton(i);
      return await handleTradeButton(i);
    }
    if (i.isStringSelectMenu()) {
      if (i.customId.startsWith('stat_')) return await handleStatSelectMenu(i);
      return await handleTradeSelectMenu(i);
    }
    if (i.isModalSubmit()) return await handleTradeModalSubmit(i);
    if (!i.isChatInputCommand() || !i.inGuild()) return;
    const cfg = getGuild(i.guildId);
    const member = i.member;

    switch (i.commandName) {
      case 'stat': {
        const category = i.options.getString('category', true);
        const name = i.options.getString('name');
        await i.deferReply();
        if (name) {
          const data = await getStatData();
          const items = data[category] || [];
          const found = items.find((it) => it.name.toLowerCase() === name.toLowerCase())
            || items.find((it) => it.name.toLowerCase().includes(name.toLowerCase()));
          if (found) {
            const embed = buildStatDetailEmbed(category, found);
            const prompt = await buildCategoryPrompt(category, 0);
            return i.editReply({ embeds: [embed], components: prompt.components });
          }
        }
        const prompt = await buildCategoryPrompt(category, 0);
        return i.editReply(prompt);
      }
      case 'join': {
        const vc = member.voice.channel;
        if (!vc) return i.reply({ content: '❌ Bạn phải vào kênh voice trước.', flags: ephemeral });
        if (!vc.joinable) return i.reply({ content: '❌ Bot không có quyền vào kênh này.', flags: ephemeral });
        await i.deferReply();
        await joinChannel(vc);
        return i.editReply(
          `🔊 Đã vào **${vc.name}**. Bot sẽ đọc tin nhắn của người có role: ${
            cfg.roleIds.map((r) => `<@&${r}>`).join(', ') || '_(chưa cài, dùng `/tts addrole`)_'
          }`,
        );
      }
      case 'leave':
        return i.reply(leave(i.guildId) ? '👋 Đã rời voice.' : 'Bot không ở trong voice.');
      case 'skip': {
        const s = getSession(i.guildId);
        if (!s) return i.reply({ content: 'Bot không ở trong voice.', flags: ephemeral });
        s.skip();
        return i.reply({ content: '⏭️ Đã bỏ qua.', flags: ephemeral });
      }
      case 'say': {
        if (!hasTTSRole(member, cfg) && !isAdmin(member))
          return i.reply({ content: '❌ Bạn không có role TTS.', flags: ephemeral });
        const vc = member.voice.channel;
        if (!vc) return i.reply({ content: '❌ Bạn phải vào kênh voice trước.', flags: ephemeral });
        await i.deferReply({ flags: ephemeral });
        const s = await joinChannel(vc);
        const text = i.options.getString('text');
        const opt = i.options.getString('lang');
        const lang = opt && opt !== 'auto' ? opt : resolveLang(i.user.id, cfg, text);
        const u = getUser(i.user.id);
        s.enqueue(text, lang, u.voiceId, u.engine, u.ttsMode);
        return i.editReply(`🗣️ Đang đọc (${LANGS[lang]}).`);
      }
      case 'tts':
        return await handleTTS(i, cfg, member);
      case 'value':
        if (i.options.getSubcommand() === 'trade') {
          return await handleTradeCommand(i, member);
        }
        return await handleValue(i, member);
      case 'wfl':
        return await handleTradeCommand(i, member);
      case 'roblox':
        return await handleRobloxCommand(i, cfg, member);
      case 'val':
        return await handleValorantCommand(i);
    }
  } catch (e) {
    console.error('[cmd] Lỗi:', e);
    const content = `❌ Lỗi: ${e.message}`;
    if (i.deferred || i.replied) await i.editReply(content).catch(() => {});
    else await i.reply({ content, flags: ephemeral }).catch(() => {});
  }
});

async function handleTTS(i, cfg, member) {
  const sub = i.options.getSubcommand();
  if (i.options.getSubcommandGroup() === 'word') return handleWord(i, cfg, member, sub);
  if (sub === 'voice') {
    const lang = i.options.getString('lang');
    getUser(i.user.id).lang = lang;
    await flushNow();
    return i.reply({
      content: `✅ Giọng của bạn: **${lang === 'auto' ? 'Tự động' : LANGS[lang]}**`,
      flags: ephemeral,
    });
  }
  if (sub === 'character') {
    const voiceId = i.options.getString('voice');
    getUser(i.user.id).voiceId = voiceId;
    await flushNow();
    const vName = voiceChoices.find((c) => c.value === voiceId)?.name || voiceId;
    return i.reply({
      content: `✅ Nhân vật giọng đọc của bạn: **${vName}**`,
      flags: ephemeral,
    });
  }
  if (sub === 'servervoice') {
    if (!isAdmin(member) && !isOwner(i.user.id))
      return i.reply({ content: '❌ Cần quyền **Manage Server**.', flags: ephemeral });
    const voiceId = i.options.getString('voice');
    cfg.voiceId = voiceId;
    await flushNow();
    const vName = voiceChoices.find((c) => c.value === voiceId)?.name || voiceId;
    return i.reply({
      content: `✅ Nhân vật giọng mặc định của server: **${vName}**`,
      flags: ephemeral,
    });
  }
  if (sub === 'customvoice') {
    const rawId = i.options.getString('voice_id');
    const voiceId = rawId?.trim();
    if (!voiceId) {
      getUser(i.user.id).voiceId = null;
      await flushNow();
      return i.reply({
        content: '🔄 Đã khôi phục nhân vật giọng của bạn về mặc định server.',
        flags: ephemeral,
      });
    }
    getUser(i.user.id).voiceId = voiceId;
    await flushNow();
    return i.reply({
      content: `✅ Đã lưu Voice ID riêng cho bạn: \`${voiceId}\`\n💡 *Nếu bạn đã train/clone giọng trên ElevenLabs, bot sẽ dùng đúng chất giọng này khi bạn chat!*`,
      flags: ephemeral,
    });
  }
  if (sub === 'servercustomvoice') {
    if (!isAdmin(member) && !isOwner(i.user.id))
      return i.reply({ content: '❌ Cần quyền **Manage Server**.', flags: ephemeral });
    const rawId = i.options.getString('voice_id');
    const voiceId = rawId?.trim();
    if (!voiceId) {
      cfg.voiceId = null;
      await flushNow();
      return i.reply({
        content: '🔄 Đã khôi phục nhân vật giọng mặc định của server về mặc định (Adam).',
        flags: ephemeral,
      });
    }
    cfg.voiceId = voiceId;
    await flushNow();
    return i.reply({
      content: `✅ Đã đặt Voice ID riêng mặc định cho cả server: \`${voiceId}\`\n💡 *Tất cả thành viên trong server chưa cài giọng riêng sẽ dùng giọng này.*`,
      flags: ephemeral,
    });
  }
  if (sub === 'engine') {
    if (!isAdmin(member) && !isOwner(i.user.id))
      return i.reply({ content: '❌ Cần quyền **Manage Server**.', flags: ephemeral });
    const eng = i.options.getString('engine');
    cfg.engine = eng;
    await flushNow();
    return i.reply({
      content: `✅ Đã chuyển bộ đọc âm thanh sang: **${engineName(eng)}**`,
      flags: ephemeral,
    });
  }
  if (sub === 'mode') {
    const mode = i.options.getString('mode');
    const label = mode === 'smooth' ? '🎭 Mượt mà & Hài hước (Một giọng)' : '🔀 Song ngữ đổi giọng Mỹ';
    if (isAdmin(member) || isOwner(i.user.id)) {
      cfg.ttsMode = mode;
      await flushNow();
      return i.reply({ content: `✅ Đã đặt kiểu đọc cho server: **${label}**`, flags: ephemeral });
    }
    getUser(i.user.id).ttsMode = mode;
    await flushNow();
    return i.reply({ content: `✅ Đã đặt kiểu đọc của bạn: **${label}**`, flags: ephemeral });
  }
  if (sub === 'settings') {
    const currentVoiceId = cfg.voiceId || DEFAULT_VOICE_ID;
    const matchedVoice = voiceChoices.find((c) => c.value === currentVoiceId);
    const voiceLabel = matchedVoice ? matchedVoice.name : `Tùy chỉnh (\`${currentVoiceId}\`)`;
    const e = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('⚙️ Cài đặt TTS')
      .addFields(
        { name: 'Trạng thái', value: cfg.enabled ? '🟢 Bật' : '🔴 Tắt', inline: true },
        {
          name: 'Bộ đọc (Engine)',
          value: engineName(cfg.engine),
          inline: true,
        },
        {
          name: 'Kiểu đọc tiếng Anh',
          value: cfg.ttsMode === 'split' ? '🔀 Đổi giọng Mỹ' : '🎭 Mượt mà & Hài hước (Một giọng)',
          inline: true,
        },
        {
          name: 'Giọng mặc định',
          value: cfg.defaultLang === 'auto' ? 'Tự động' : LANGS[cfg.defaultLang],
          inline: true,
        },
        { name: 'Nhân vật giọng (nếu dùng ElevenLabs)', value: voiceLabel, inline: true },
        { name: 'Đọc tên', value: cfg.sayName ? 'Có' : 'Không', inline: true },
        { name: 'Tự vào voice', value: cfg.autoJoin ? 'Có' : 'Không', inline: true },
        { name: 'Bỏ qua tin bắt đầu bằng', value: `\`${cfg.ignorePrefix}\``, inline: true },
        {
          name: 'Role được đọc',
          value: cfg.roleIds.map((r) => `<@&${r}>`).join(', ') || '_Chưa có — bot sẽ không đọc ai_',
        },
        {
          name: 'Kênh chat thêm',
          value: cfg.channelIds.map((c) => `<#${c}>`).join(', ') || '_Chỉ chat của kênh voice_',
        },
      );
    return i.reply({ embeds: [e], flags: ephemeral });
  }

  if (!isAdmin(member) && !isOwner(i.user.id))
    return i.reply({ content: '❌ Cần quyền **Manage Server**.', flags: ephemeral });

  const toggleList = (list, id, add) => {
    const idx = list.indexOf(id);
    if (add && idx === -1) list.push(id);
    if (!add && idx !== -1) list.splice(idx, 1);
  };
  let reply;
  switch (sub) {
    case 'addrole': {
      const r = i.options.getRole('role');
      toggleList(cfg.roleIds, r.id, true);
      reply = `✅ Bot sẽ đọc tin nhắn của người có role ${r}.`;
      break;
    }
    case 'removerole': {
      const r = i.options.getRole('role');
      toggleList(cfg.roleIds, r.id, false);
      reply = `✅ Đã bỏ role ${r}.`;
      break;
    }
    case 'addchannel': {
      const c = i.options.getChannel('channel');
      toggleList(cfg.channelIds, c.id, true);
      reply = `✅ Bot sẽ đọc tin nhắn trong ${c}.`;
      break;
    }
    case 'removechannel': {
      const c = i.options.getChannel('channel');
      toggleList(cfg.channelIds, c.id, false);
      reply = `✅ Đã bỏ kênh ${c}.`;
      break;
    }
    case 'defaultlang':
      cfg.defaultLang = i.options.getString('lang');
      reply = `✅ Giọng mặc định: **${cfg.defaultLang === 'auto' ? 'Tự động' : LANGS[cfg.defaultLang]}**`;
      break;
    case 'toggle':
      cfg.enabled = i.options.getBoolean('enabled');
      reply = cfg.enabled ? '🟢 Đã bật TTS.' : '🔴 Đã tắt TTS.';
      break;
    case 'sayname':
      cfg.sayName = i.options.getBoolean('enabled');
      reply = `✅ Đọc tên người gửi: **${cfg.sayName ? 'Có' : 'Không'}**`;
      break;
    case 'autojoin':
      cfg.autoJoin = i.options.getBoolean('enabled');
      reply = `✅ Tự vào voice: **${cfg.autoJoin ? 'Có' : 'Không'}**`;
      break;
  }
  await flushNow();
  return i.reply({ content: reply, flags: ephemeral });
}

async function handleWord(i, cfg, member, sub) {
  if (sub === 'list') {
    const fmt = ([w, e]) => `\`${w}\` → ${e.say} _(${e.lang})_`;
    const custom = Object.entries(cfg.dict).map(fmt);
    const builtin = Object.entries(BUILTIN_DICT)
      .filter(([w]) => !cfg.dict[w])
      .map(fmt);
    const e = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('📖 Từ điển phát âm')
      .addFields(
        { name: 'Của server', value: custom.join('\n').slice(0, 1024) || '_Chưa có — dùng `/tts word add`_' },
        { name: 'Có sẵn', value: builtin.join('\n').slice(0, 1024) || '_Trống_' },
      );
    return i.reply({ embeds: [e], flags: ephemeral });
  }

  if (!isAdmin(member) && !isOwner(i.user.id))
    return i.reply({ content: '❌ Cần quyền **Manage Server**.', flags: ephemeral });

  const word = i.options.getString('word').trim().toLowerCase();
  if (sub === 'add') {
    const say = i.options.getString('say').trim();
    const lang = i.options.getString('lang');
    cfg.dict[word] = { say, lang };
    await flushNow();
    return i.reply({ content: `✅ \`${word}\` sẽ được đọc là **${say}** (${LANGS[lang]}).`, flags: ephemeral });
  }
  if (sub === 'remove') {
    if (!cfg.dict[word])
      return i.reply({ content: `❌ \`${word}\` không có trong từ điển của server.`, flags: ephemeral });
    delete cfg.dict[word];
    await flushNow();
    return i.reply({ content: `✅ Đã xoá \`${word}\`.`, flags: ephemeral });
  }
}

// ---------------- Value List Handlers ----------------
async function handleValue(i, member) {
  const sub = i.options.getSubcommand();

  switch (sub) {
    case 'search': {
      const query = i.options.getString('item');
      const item = findValue(query);
      if (!item) {
        return i.reply({
          content: `❌ Không tìm thấy item nào có tên "${query}". Hãy gõ để chọn từ gợi ý!`,
          flags: ephemeral,
        });
      }

      await i.reply({ embeds: [valueEmbed(item)] });

      if (i.options.getBoolean('speak')) {
        const vc = member.voice.channel;
        if (!vc) {
          return i.followUp({ content: '⚠️ Bạn hãy vào phòng voice để bot đọc giá trị.', flags: ephemeral });
        }
        const s = await joinChannel(vc);
        const lang = i.options.getString('lang') ?? (getUser(i.user.id).lang === 'en' ? 'en' : 'vi');
        s.enqueue(valueSpeech(item, lang), lang);
      }
      return;
    }

    case 'list': {
      const category = i.options.getString('category');
      const tier = i.options.getString('tier');
      const isShiny = i.options.getBoolean('shiny');
      const isUnob = i.options.getBoolean('unob');

      const list = allValues({
        category: category ?? 'all',
        tier: tier ?? undefined,
        isShiny: isShiny === null ? undefined : isShiny,
        isUnob: isUnob === null ? undefined : isUnob,
      });

      const filters = [];
      if (category && category !== 'all') filters.push(CATEGORIES[category]?.label);
      if (tier) filters.push(tier);
      if (isShiny) filters.push('Shiny / Rainbow');
      if (isUnob) filters.push('Unobtainable');

      const title = filters.length ? `📊 Danh sách (${filters.join(' • ')})` : '📊 Danh sách AA Value List';

      if (!list.length) {
        return i.reply({
          content: `🔍 Không tìm thấy item nào phù hợp với bộ lọc đã chọn.`,
          flags: ephemeral,
        });
      }

      // Giới hạn 25 item mỗi trang hiển thị
      const display = list.slice(0, 25);
      const lines = display.map((it) => {
        const cat = CATEGORIES[it.category] ?? CATEGORIES.unit;
        const shiny = it.isShiny ? '✨' : '';
        const unob = it.isUnob ? '🔒' : '';
        return `${cat.emoji}${shiny}${unob} **${it.name}** • Value: \`${it.value}\` • Demand: \`${it.demand}\``;
      });

      const e = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(`${title} — Tìm thấy ${list.length} mục`)
        .setURL(SHEET_URL)
        .setDescription(lines.join('\n'))
        .setFooter({
          text: list.length > 25 ? `Hiển thị 25/${list.length} mục. Dùng /value search để xem chi tiết từng món.` : 'Dùng /value search để xem chi tiết.',
        });

      return i.reply({ embeds: [e] });
    }

    case 'info': {
      const all = Object.values(state.values || {});
      const gamepasses = all.filter((i) => i.category === 'gamepass').length;
      const units = all.filter((i) => i.category === 'unit').length;
      const sTier = all.filter((i) => i.tier === 'S Tier').length;
      const aTier = all.filter((i) => i.tier === 'A Tier').length;
      const bTier = all.filter((i) => i.tier === 'B Tier').length;
      const cTier = all.filter((i) => i.tier === 'C Tier').length;
      const skins = all.filter((i) => i.category === 'skin').length;
      const relics = all.filter((i) => i.category === 'relic').length;
      const shinies = all.filter((i) => i.isShiny).length;
      const unobs = all.filter((i) => i.isUnob).length;

      const e = new EmbedBuilder()
        .setColor(0x00b0f4)
        .setTitle('📊 Thông tin AA Value List')
        .setURL(SHEET_URL)
        .setDescription(`Bảng giá được đồng bộ trực tiếp từ [Google Spreadsheet chính thức](${SHEET_URL}).`)
        .addFields(
          { name: '📦 Tổng số item', value: `\`${all.length}\``, inline: true },
          { name: '🎮 Gamepasses', value: `\`${gamepasses}\``, inline: true },
          { name: '⚔️ Tổng Units', value: `\`${units}\``, inline: true },
          {
            name: '🏆 Phân hạng Unit',
            value: `• **S Tier**: ${sTier}\n• **A Tier**: ${aTier}\n• **B Tier**: ${bTier}\n• **C Tier**: ${cTier}`,
            inline: true,
          },
          {
            name: '✨ Phân loại đặc biệt',
            value: `• **Shiny / Rainbow**: ${shinies}\n• **Unobtainable (Unob)**: ${unobs}\n• **Skins**: ${skins}\n• **Relics**: ${relics}`,
            inline: true,
          },
          {
            name: '🕒 Lần đồng bộ gần nhất',
            value: state.lastSync ? `<t:${Math.floor(new Date(state.lastSync).getTime() / 1000)}:R>` : 'Chưa có',
            inline: true,
          },
        )
        .setFooter({ text: 'Bot tự động đồng bộ mỗi 30 phút một lần • /value sync để cập nhật ngay' });

      return i.reply({ embeds: [e] });
    }

    case 'sync': {
      if (!isAdmin(member) && !isOwner(i.user.id)) {
        return i.reply({ content: '❌ Bạn cần quyền **Manage Server** để đồng bộ dữ liệu.', flags: ephemeral });
      }
      await i.deferReply();
      try {
        const count = await syncValues();
        return i.editReply(
          `✅ Đã đồng bộ thành công **${count}** items từ [Google Spreadsheet](${SHEET_URL})!\nThời gian: <t:${Math.floor(
            Date.now() / 1000,
          )}:R>`,
        );
      } catch (err) {
        return i.editReply(`❌ Lỗi khi đồng bộ từ Google Sheet: ${err.message}`);
      }
    }
  }
}

async function handleTradeCommand(i, member) {
  const giveStr = i.options.getString('give');
  const getStr = i.options.getString('get');

  const giveParsed = parseTradeItems(giveStr);
  const getParsed = parseTradeItems(getStr);

  const notFound = [...giveParsed.notFound, ...getParsed.notFound];

  const tid = Math.random().toString(36).slice(2, 9);
  const result = evaluateTrade(giveParsed.items, getParsed.items);
  const embed = tradeEmbed(result, notFound);
  const row = tradeActionRow(tid);

  const replyMsg = await i.reply({
    embeds: [embed],
    components: [row],
    fetchReply: true,
  });

  tradeSessions.set(tid, {
    messageId: replyMsg.id,
    channelId: i.channelId,
    guildId: i.guildId,
    userId: i.user.id,
    give: giveParsed.items,
    get: getParsed.items,
    notFound,
    lastUpdated: Date.now(),
  });

  if (i.options.getBoolean('speak') && (giveParsed.items.length || getParsed.items.length)) {
    const vc = member.voice.channel;
    if (vc) {
      const s = await joinChannel(vc);
      const lang = i.options.getString('lang') ?? (getUser(i.user.id).lang === 'en' ? 'en' : 'vi');
      s.enqueue(tradeSpeech(result, lang), lang);
    }
  }
}

async function handleRobloxCommand(i, cfg, member) {
  const sub = i.options.getSubcommand();

  switch (sub) {
    case 'channel': {
      if (!isAdmin(member) && !isOwner(i.user.id)) {
        return i.reply({
          content: '❌ Bạn cần quyền **Quản lý Server** (Manage Server) để thiết lập kênh thông báo.',
          flags: ephemeral,
        });
      }

      const channel = i.options.getChannel('channel');
      const botPerms = channel.permissionsFor(i.guild.members.me);
      if (
        !botPerms ||
        !botPerms.has([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
        ])
      ) {
        return i.reply({
          content: `⚠️ Bot thiếu quyền tại kênh ${channel}! Vui lòng đảm bảo bot có các quyền: **Xem kênh**, **Gửi tin nhắn** và **Nhúng liên kết (Embed Links)**.`,
          flags: ephemeral,
        });
      }

      cfg.robloxChannelId = channel.id;
      await flushNow();

      return i.reply({
        content: `✅ Đã thiết lập kênh thông báo tự động cập nhật Roblox PC (Windows) tại ${channel}!\n• Khi Roblox có phiên bản Windows mới, bot sẽ tự động gửi thông báo chi tiết vào kênh này.\n• Dùng \`/roblox role\` để cài đặt role được ping khi có update.\n• Dùng \`/roblox test\` để gửi thử thông báo mẫu kiểm tra hiển thị.`,
      });
    }

    case 'removechannel': {
      if (!isAdmin(member) && !isOwner(i.user.id)) {
        return i.reply({
          content: '❌ Bạn cần quyền **Quản lý Server** để tắt kênh thông báo.',
          flags: ephemeral,
        });
      }

      cfg.robloxChannelId = null;
      cfg.robloxRolePingId = null;
      await flushNow();

      return i.reply({
        content: '🗑️ Đã tắt tự động thông báo cập nhật Roblox PC trên server này.',
      });
    }

    case 'role': {
      if (!isAdmin(member) && !isOwner(i.user.id)) {
        return i.reply({
          content: '❌ Bạn cần quyền **Quản lý Server** để cài đặt role ping.',
          flags: ephemeral,
        });
      }

      const role = i.options.getRole('role');
      if (role) {
        cfg.robloxRolePingId = role.id;
        await flushNow();
        return i.reply({
          content: `🔔 Khi có bản cập nhật Roblox Windows mới, bot sẽ ping role ${role}.`,
        });
      } else {
        cfg.robloxRolePingId = null;
        await flushNow();
        return i.reply({
          content: '🔕 Đã tắt tính năng ping role khi có bản cập nhật Roblox mới.',
        });
      }
    }

    case 'check': {
      await i.deferReply();
      const { current, past, future, error } = await fetchRobloxVersions();
      if (error || !current?.Windows) {
        return i.editReply(`❌ Không thể kết nối tới WEAO API: ${error || 'Không nhận được dữ liệu'}`);
      }
      const payload = buildRobloxEmbed({ current, past, future, isUpdate: false });
      return i.editReply(payload);
    }

    case 'test': {
      if (!isAdmin(member) && !isOwner(i.user.id)) {
        return i.reply({
          content: '❌ Bạn cần quyền **Quản lý Server** để gửi tin nhắn test.',
          flags: ephemeral,
        });
      }

      if (!cfg.robloxChannelId) {
        return i.reply({
          content: '❌ Server này chưa cài đặt kênh thông báo! Hãy dùng lệnh `/roblox channel` trước.',
          flags: ephemeral,
        });
      }

      await i.deferReply({ flags: ephemeral });
      const { current, past, future, error } = await fetchRobloxVersions();
      if (error || !current?.Windows) {
        return i.editReply(`❌ Không thể kết nối tới WEAO API: ${error || 'Lỗi dữ liệu'}`);
      }

      const sent = await sendRobloxNotification(client, {
        current,
        past,
        future,
        isUpdate: false,
        isTest: true,
        targetGuildId: i.guildId,
      });

      if (sent > 0) {
        return i.editReply(`✅ Đã gửi thông báo kiểm tra mẫu thành công vào kênh <#${cfg.robloxChannelId}>!`);
      } else {
        return i.editReply(`⚠️ Không thể gửi tin nhắn vào kênh <#${cfg.robloxChannelId}>. Vui lòng kiểm tra lại quyền hạn của bot trong kênh đó.`);
      }
    }

    case 'settings': {
      const channelText = cfg.robloxChannelId ? `<#${cfg.robloxChannelId}>` : '*(Chưa cài đặt - dùng `/roblox channel`)*';
      const roleText = cfg.robloxRolePingId
        ? cfg.robloxRolePingId === 'everyone' || cfg.robloxRolePingId === i.guildId
          ? '@everyone'
          : `<@&${cfg.robloxRolePingId}>`
        : '*(Không ping role)*';
      const lastVer = state.roblox?.lastWindowsVersion || 'Chưa có dữ liệu';
      const lastFutureVer = state.roblox?.lastFutureWindowsVersion || 'Chưa phát hiện';
      const lastCheck = state.roblox?.lastCheck
        ? `<t:${Math.floor(state.roblox.lastCheck / 1000)}:R>`
        : 'Chưa có dữ liệu';

      const embed = new EmbedBuilder()
        .setTitle('⚙️ Cấu Hình Thông Báo Roblox PC (Windows)')
        .setColor(0x00a2ff)
        .setThumbnail(ROBLOX_ICON_URL)
        .setDescription('Hệ thống theo dõi tự động phiên bản Roblox PC thông qua WEAO API (Live & Future).')
        .addFields(
          { name: '📢 Kênh nhận thông báo', value: channelText, inline: true },
          { name: '🔔 Role được ping', value: roleText, inline: true },
          { name: '⏱️ Tần suất kiểm tra', value: 'Tự động mỗi 3 phút', inline: true },
          { name: '🖥️ Phiên bản Live hiện tại', value: `\`${lastVer}\``, inline: true },
          { name: '🔮 Phiên bản Future gần nhất', value: `\`${lastFutureVer}\``, inline: true },
          { name: '🕒 Lần kiểm tra gần nhất', value: lastCheck, inline: true },
        )
        .setFooter({ text: 'Dùng /roblox check để kiểm tra phiên bản mới nhất ngay lập tức' });

      return i.reply({ embeds: [embed] });
    }
  }
}

async function handleValorantCommand(i) {
  const sub = i.options.getSubcommand();

  switch (sub) {
    case 'login': {
      await i.deferReply({ flags: ephemeral });
      const username = i.options.getString('username');
      const password = i.options.getString('password');
      const res = await loginWithCredentials(i.user.id, username, password);
      if (res.status === '2fa_required') {
        return i.editReply(
          `🔐 Tài khoản bật xác thực 2 bước (2FA). Riot đã gửi mã về **${res.emailHint}**.\nHãy nhập lệnh \`/val 2fa code:<mã_6_số>\` trong vòng 5 phút để hoàn tất đăng nhập.`,
        );
      }
      return i.editReply(
        `✅ Đã liên kết tài khoản Riot **${res.riotId}** (khu vực **${res.region.toUpperCase()}**).\n🔒 Mật khẩu không được lưu lại; chỉ token phiên đã mã hóa được lưu để check \`/val store\`.`,
      );
    }

    case '2fa': {
      await i.deferReply({ flags: ephemeral });
      const code = i.options.getString('code');
      const res = await submit2FACode(i.user.id, code);
      return i.editReply(
        `✅ Xác thực 2FA thành công! Đã liên kết **${res.riotId}** (khu vực **${res.region.toUpperCase()}**). Dùng \`/val store\` để xem shop hôm nay.`,
      );
    }

    case 'cookies': {
      await i.deferReply({ flags: ephemeral });
      const ssid = i.options.getString('ssid');
      const res = await loginWithSsid(i.user.id, ssid);
      return i.editReply(
        `✅ Đã liên kết qua cookie \`ssid\` thành công!\n🎮 Tài khoản: **${res.riotId}** (khu vực **${res.region.toUpperCase()}**)\nDùng \`/val store\` để xem cửa hàng hôm nay.`,
      );
    }

    case 'store': {
      await i.deferReply();
      const store = await fetchDailyStore(i.user.id);
      const embeds = buildStoreEmbeds(store);
      return i.editReply({ embeds });
    }

    case 'status': {
      const val = getValorantStatus(i.user.id);
      if (!val) {
        return i.reply({
          content: 'ℹ️ Bạn chưa liên kết tài khoản Valorant nào. Dùng `/val login` hoặc `/val cookies` để bắt đầu.',
          flags: ephemeral,
        });
      }
      const updated = val.updatedAt ? `<t:${Math.floor(val.updatedAt / 1000)}:R>` : 'Không rõ';
      return i.reply({
        content: `🎮 Tài khoản Riot đang liên kết: **${val.riotId}**\n🌍 Khu vực: **${(val.region || 'ap').toUpperCase()}**\n🕒 Cập nhật phiên gần nhất: ${updated}`,
        flags: ephemeral,
      });
    }

    case 'forget': {
      const removed = forgetValorantUser(i.user.id);
      return i.reply({
        content: removed
          ? '🗑️ Đã xóa toàn bộ token và thông tin Valorant của bạn khỏi bot.'
          : 'ℹ️ Bạn chưa có dữ liệu Valorant nào được lưu.',
        flags: ephemeral,
      });
    }
  }
}

async function handleAutocomplete(i) {
  const focusedOption = i.options.getFocused(true);

  // Nếu đang gõ ở ô give hoặc get của kèo trade
  if (focusedOption.name === 'give' || focusedOption.name === 'get') {
    const choices = handleTradeAutocomplete(focusedOption.value);
    return await i.respond(choices.slice(0, 25));
  }

  const focused = focusedOption.value;
  const choices = searchValues(focused, 25).map((it) => {
    const cat = CATEGORIES[it.category] ?? CATEGORIES.unit;
    const shiny = it.isShiny ? '✨' : '';
    const tier = it.tier ? `[${it.tier}] ` : '';
    return {
      name: `${shiny}${cat.emoji} ${tier}${it.name} (Val: ${it.value})`.slice(0, 100),
      value: it.key,
    };
  });
  await i.respond(
    choices.length
      ? choices
      : [{ name: focused.slice(0, 100) || 'Gõ để tìm kiếm...', value: focused.slice(0, 100) || 'none' }],
  );
}

// ---------------- Shutdown Gracefully ----------------
let isShuttingDown = false;
let watchdogTimer = null;

async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[bot] Nhận tín hiệu ${signal}, đang lưu toàn bộ dữ liệu an toàn trước khi thoát...`);
  const forceExit = setTimeout(() => process.exit(1), 8_000);
  forceExit.unref();

  clearInterval(watchdogTimer);
  clearInterval(syncInterval);
  clearInterval(robloxInterval);

  try {
    httpServer?.close();
  } catch {}
  try {
    await flushNow();
    console.log('[store] Đã lưu dữ liệu MongoDB & local backup thành công.');
  } catch (err) {
    console.error('[store] Lỗi khi lưu dữ liệu trước khi thoát:', err.message);
  }
  try {
    client.destroy();
  } catch {}
  process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// ---------------- Watchdog & Login ----------------
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

async function loginWithTimeout(timeoutMs = 45_000) {
  let timer;
  try {
    await Promise.race([
      client.login(process.env.DISCORD_TOKEN),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Discord login timeout sau ${timeoutMs / 1000}s`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function probeDiscordGatewayRest() {
  try {
    const res = await fetch('https://discord.com/api/v10/gateway/bot', {
      headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}` },
      signal: AbortSignal.timeout(8_000),
    });
    const retryAfter = res.headers.get('retry-after');
    return `HTTP ${res.status}${retryAfter ? ` (retry-after=${retryAfter}s)` : ''}`;
  } catch (e) {
    return `fetch error: ${e?.message || e}`;
  }
}

async function loginWithRetry() {
  const backoffMs = [10_000];
  for (let attempt = 1; attempt <= backoffMs.length + 1; attempt++) {
    loginAttempt = attempt;
    console.log(`[bot] Đang đăng nhập Discord (lần ${attempt})...`);
    const loginWarnTimer = setTimeout(() => {
      if (!client.isReady()) {
        console.warn(
          '[bot] Cảnh báo: Đăng nhập Discord quá 15s chưa xong (có thể IP Render đang bị Discord rate-limit/chặn REST hoặc Gateway).',
        );
      }
    }, 15_000);

    try {
      await loginWithTimeout(30_000);
      hasLoggedInOnce = true;
      lastReadyAt = Date.now();
      lastLoginError = null;
      return;
    } catch (err) {
      const msg = err?.message || String(err);
      const probe = await probeDiscordGatewayRest();
      lastLoginError = `${msg} | gateway/bot: ${probe}`;
      console.error(`[bot] Lỗi đăng nhập Discord (lần ${attempt}): ${lastLoginError}`);
      try {
        client.destroy();
      } catch {}
      if (attempt > backoffMs.length) {
        console.error('[bot] Đăng nhập thất bại sau nhiều lần thử, thoát để Render khởi động lại.');
        await flushNow().catch(() => {});
        process.exit(1);
      }
      const wait = backoffMs[attempt - 1];
      console.log(`[bot] Thử lại sau ${wait / 1000}s...`);
      await new Promise((r) => setTimeout(r, wait));
    } finally {
      clearTimeout(loginWarnTimer);
    }
  }
}

let lastWatchdogTick = Date.now();
let recoveryAttempted = false;

watchdogTimer = setInterval(async () => {
  if (isShuttingDown) return;
  const now = Date.now();
  const loopLag = now - lastWatchdogTick - 30_000;
  lastWatchdogTick = now;
  if (loopLag > 10_000) {
    console.warn(`[watchdog] Event loop bị chậm ${Math.round(loopLag / 1000)}s`);
  }

  if (client.isReady()) {
    lastReadyAt = now;
    recoveryAttempted = false;
    return;
  }

  if (!hasLoggedInOnce) return;

  const downMs = now - lastReadyAt;
  if (downMs >= 180_000) {
    console.error(`[watchdog] Bot mất kết nối Discord quá ${Math.round(downMs / 1000)}s, tự khởi động lại...`);
    await flushNow().catch(() => {});
    process.exit(1);
  }

  if (downMs >= 90_000 && !recoveryAttempted) {
    recoveryAttempted = true;
    console.warn(`[watchdog] Bot mất kết nối ${Math.round(downMs / 1000)}s, thử khôi phục kết nối Discord...`);
    try {
      client.destroy();
      await loginWithTimeout(30_000);
      lastReadyAt = Date.now();
      recoveryAttempted = false;
      console.log('[watchdog] Đã khôi phục kết nối Discord thành công!');
    } catch (err) {
      console.error('[watchdog] Khôi phục thất bại:', err?.message || err);
    }
  }
}, 30_000);

await initStore();
await loginWithRetry();
