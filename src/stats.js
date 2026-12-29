import {
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} from 'discord.js';

export const STAT_DOC_URL =
  'https://docs.google.com/document/d/1vnWq7X1TKXg0b_7BT5-iZNc1UCGLL3K_oI9i7_UQGSk/edit?usp=sharing';

const CACHE_TTL_MS = 30 * 60 * 1000; // 30 phút

const TAB_IDS = {
  fruits: 't.pi7m0ccgcwjb',
  weaponNoBounty: 't.8ljxp9ydzfok',
  weaponMaxBounty: 't.2djrpjhjzznc',
  fightingStyles: 't.30adfmb1ijcs',
  metaItems: 't.tbi84c7uia62',
};

export const STAT_CATEGORIES = [
  { name: '🥊 Fighting Style', value: 'fighting_style' },
  { name: '🍎 Fruit', value: 'fruit' },
  { name: '⚔️ Weapon', value: 'weapon' },
  { name: '🛡️ Meta Items', value: 'meta' },
];

let cache = {
  fetchedAt: 0,
  data: null,
};

function cleanText(str) {
  return String(str || '')
    .replace(/\u000b/g, '\n')
    .replace(/[\u0010\u0011\u0012\u001c]/g, '')
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractTabsFromHtml(html) {
  const chunkRegex = /DOCS_modelChunk\s*=\s*(\{[\s\S]*?\});\s*(?:DOCS_|<\/script>)/g;
  const tabs = {};
  let m;
  while ((m = chunkRegex.exec(html)) !== null) {
    try {
      const chunk = JSON.parse(m[1]);
      for (const part of chunk.parts || []) {
        for (const cmd of part.commands || []) {
          if (
            cmd.ty === 'nm' &&
            Array.isArray(cmd.nmr) &&
            cmd.nmr[0] === 'ksm' &&
            cmd.nmc?.ty === 'is' &&
            typeof cmd.nmc.s === 'string'
          ) {
            const tabId = cmd.nmr[1];
            tabs[tabId] = (tabs[tabId] || '') + cmd.nmc.s;
          } else if (cmd.ty === 'is' && typeof cmd.s === 'string') {
            tabs._default = (tabs._default || '') + cmd.s;
          }
        }
      }
    } catch {
      // ignore non-JSON chunk
    }
  }
  return tabs;
}

function parseTables(raw) {
  const tables = [];
  let idx = 0;
  while (true) {
    const start = raw.indexOf('\u0010', idx);
    if (start === -1) break;
    let end = raw.indexOf('\u0011', start);
    if (end === -1) end = raw.length;

    const before = cleanText(raw.slice(idx, start));
    const tableRaw = raw.slice(start + 1, end);
    const rows = tableRaw
      .split('\u0012')
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) =>
        r
          .split('\u001c')
          .slice(1)
          .map((c) => cleanText(c)),
      );

    tables.push({ before, rows });
    idx = end + 1;
  }
  return tables;
}

function parseFightingStyles(raw) {
  if (!raw) return [];
  const tables = parseTables(raw);
  const items = [];
  for (const t of tables) {
    if (!t.rows.length) continue;
    const lines = t.before
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const title = lines[0] || 'Unknown Style';
    const note = lines.slice(1).join('\n');
    const dataRows = t.rows.slice(1).filter((r) => r.some(Boolean));
    if (!dataRows.length) continue;
    items.push({
      key: title.toLowerCase(),
      name: title,
      note,
      abilities: dataRows.map((r) => ({
        ability: r[0] || '-',
        maxDamage: r[1] || '-',
        baseCap: r[2] || '-',
        maxBountyCap: r[3] || '-',
      })),
    });
  }
  return items;
}

function parseFruits(raw) {
  if (!raw) return [];
  const items = [];
  const rows = raw
    .split('\u0012')
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) =>
      r
        .split('\u001c')
        .slice(1)
        .map((c) => cleanText(c)),
    );

  for (const r of rows) {
    const name = r[0];
    if (!name || /^fruits$/i.test(name)) continue;
    if (r.length < 2) continue;
    items.push({
      key: name.toLowerCase(),
      name,
      damage: r[1] || '-',
      noBountyCap: r[2] || '-',
      maxBountyCap: r[3] || '-',
    });
  }
  return items;
}

function parseNoBountyM1Map(raw) {
  const map = new Map();
  if (!raw) return map;
  const lines = cleanText(raw).split('\n');
  let currentName = null;
  const isCapLine = (line) =>
    /^\d/.test(line) || /^(uncapped|n\/a|none|base|max)/i.test(line) || /buff/i.test(line);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!isCapLine(line)) {
      currentName = line.toLowerCase();
      if (!map.has(currentName)) map.set(currentName, []);
    } else if (currentName) {
      map.get(currentName).push(line);
    }
  }
  return map;
}

function parseWeapons(raw, noBountyRaw) {
  if (!raw) return [];
  const noBountyMap = parseNoBountyM1Map(noBountyRaw);
  const items = [];
  const rows = raw
    .split('\u0012')
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) =>
      r
        .split('\u001c')
        .slice(1)
        .map((c) => cleanText(c)),
    );

  for (const r of rows) {
    const name = r[0];
    if (!name || /^weapon name$/i.test(name)) continue;
    if (r.length < 2) continue;
    const key = name.toLowerCase();
    const caps =
      noBountyMap.get(key) ||
      noBountyMap.get(key.replace(/\(3ss\)/i, '(3ss sword)')) ||
      [];
    items.push({
      key,
      name,
      m1Damage: r[1] || '-',
      noBountyCaps: caps,
      skillDamage: r[2] || '-',
      capIndicator: r[3] || '-',
    });
  }
  return items;
}

function parseMetaItems(raw) {
  if (!raw) return [];
  const tables = parseTables(raw);
  const items = [];
  for (const t of tables) {
    if (!t.rows.length) continue;
    const lines = t.before
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const title = lines[0] || 'Meta Build';
    const note = lines.slice(1).join('\n');
    const dataRows = t.rows.slice(1).filter((r) => r.some(Boolean));
    if (!dataRows.length) continue;
    items.push({
      key: title.toLowerCase(),
      name: title,
      note,
      slots: dataRows.map((r) => ({
        slot: r[0] || '-',
        recommended: r[1] || '-',
        stats: r[2] || '-',
      })),
    });
  }
  return items;
}

export async function getStatData(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cache.data && now - cache.fetchedAt < CACHE_TTL_MS) {
    return cache.data;
  }

  const res = await fetch(STAT_DOC_URL, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; DiscordBot/1.0)',
    },
  });
  if (!res.ok) {
    if (cache.data) return cache.data;
    throw new Error(`Không thể tải Google Docs (HTTP ${res.status})`);
  }

  const html = await res.text();
  const tabs = extractTabsFromHtml(html);

  const data = {
    fighting_style: parseFightingStyles(tabs[TAB_IDS.fightingStyles]),
    fruit: parseFruits(tabs[TAB_IDS.fruits]),
    weapon: parseWeapons(tabs._default, tabs[TAB_IDS.weaponNoBounty]),
    meta: parseMetaItems(tabs[TAB_IDS.metaItems]),
  };

  cache = { fetchedAt: now, data };
  return data;
}

function categoryLabel(category) {
  return STAT_CATEGORIES.find((c) => c.value === category)?.name || category;
}

export async function buildCategoryPrompt(category, page = 0) {
  const data = await getStatData();
  const items = data[category] || [];
  const pageSize = 25;
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = items.slice(safePage * pageSize, (safePage + 1) * pageSize);

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`📊 Chọn ${categoryLabel(category)}`)
    .setDescription(
      items.length
        ? `Chọn một mục trong danh sách bên dưới để xem chi tiết stat cap.\nTổng cộng: **${items.length}** mục${
            totalPages > 1 ? ` (Trang **${safePage + 1}/${totalPages}**)` : ''
          }.`
        : 'Không tìm thấy dữ liệu trong mục này.',
    )
    .setFooter({ text: 'Nguồn: Google Docs GPO Stat Cap (tự động đồng bộ)' });

  const components = [];
  if (slice.length > 0) {
    const select = new StringSelectMenuBuilder()
      .setCustomId(`stat_select:${category}:${safePage}`)
      .setPlaceholder(`Chọn ${categoryLabel(category)}...`)
      .addOptions(
        slice.map((item, idx) => ({
          label: item.name.slice(0, 100),
          value: String(safePage * pageSize + idx),
        })),
      );
    components.push(new ActionRowBuilder().addComponents(select));
  }

  const navButtons = [];
  if (totalPages > 1) {
    navButtons.push(
      new ButtonBuilder()
        .setCustomId(`stat_page:${category}:${safePage - 1}`)
        .setLabel('◀ Trước')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage === 0),
      new ButtonBuilder()
        .setCustomId(`stat_page:${category}:${safePage + 1}`)
        .setLabel('Sau ▶')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage >= totalPages - 1),
    );
  }
  navButtons.push(
    new ButtonBuilder()
      .setCustomId(`stat_refresh:${category}:${safePage}`)
      .setLabel('🔄 Cập nhật mới nhất')
      .setStyle(ButtonStyle.Primary),
  );
  components.push(new ActionRowBuilder().addComponents(navButtons));

  return { embeds: [embed], components };
}

function formatCell(str) {
  return String(str || '-')
    .replace(/\n{2,}/g, ' — ')
    .replace(/\n/g, ' ')
    .trim() || '-';
}

export function buildStatDetailEmbed(category, item) {
  const embed = new EmbedBuilder()
    .setColor(0x2ecc71)
    .setTitle(`📊 ${item.name}`)
    .setURL(STAT_DOC_URL)
    .setFooter({ text: `${categoryLabel(category)} • Nguồn: Google Docs GPO Stat Cap` });

  if (category === 'fighting_style') {
    const shorten = (s) =>
      formatCell(s)
        .replace(/Fighting Style Mastery/gi, 'FS Mastery')
        .replace(/Strength/gi, 'Str');

    const notes = [];
    if (item.note) notes.push(formatCell(item.note));

    const rows = item.abilities.map((ab) => {
      const name = formatCell(ab.ability);
      const dmg = shorten(ab.maxDamage);
      const base = shorten(ab.baseCap);
      const maxB = shorten(ab.maxBountyCap);
      return { name, dmg, base, maxB };
    });

    const wName = Math.min(24, Math.max(7, ...rows.map((r) => r.name.length)));
    const wDmg = Math.min(12, Math.max(3, ...rows.map((r) => r.dmg.length)));
    const wBase = Math.min(20, Math.max(8, ...rows.map((r) => r.base.length)));

    const pad = (s, w) => (s.length > w ? `${s.slice(0, w - 1)}…` : s.padEnd(w));
    const header = `${pad('Ability', wName)} | ${pad('Dmg', wDmg)} | ${pad('Base Cap', wBase)} | Max Bounty`;
    const sep = `${'-'.repeat(wName)}-+-${'-'.repeat(wDmg)}-+-${'-'.repeat(wBase)}-+------------`;
    const body = rows.map(
      (r) => `${pad(r.name, wName)} | ${pad(r.dmg, wDmg)} | ${pad(r.base, wBase)} | ${r.maxB}`,
    );

    const table = ['```', header, sep, ...body, '```'].join('\n');
    embed.setDescription(table.slice(0, 4096));
    if (notes.length) {
      embed.addFields({ name: '📝 Ghi chú', value: notes.join('\n').slice(0, 1024), inline: false });
    }
  } else if (category === 'fruit') {
    const mergeBrokenLines = (txt) => {
      const rawLines = String(txt || '-')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const merged = [];
      for (const l of rawLines) {
        const isContinuation =
          merged.length > 0 &&
          (/^[\(\+\d]/.test(l) ||
            /^(uncapped|without bounty|soft cap)/i.test(l) ||
            /^[a-z]/.test(l));
        if (isContinuation) {
          merged[merged.length - 1] += ` ${l}`;
        } else {
          merged.push(l);
        }
      }
      return merged;
    };

    const highlightNums = (line) =>
      line.replace(/(\b\d+(?:\s*\+\s*\d+)?(?:\s*\([^)]+\))?|\bUncapped\b)/gi, '`$1`');

    const dmgLines = mergeBrokenLines(item.damage).map((l) => `• ${highlightNums(l)}`);
    const noBountyLines = mergeBrokenLines(item.noBountyCap).map((l) => `• ${highlightNums(l)}`);

    const maxRaw = mergeBrokenLines(item.maxBountyCap);
    const maxCaps = [];
    const notes = [];
    for (const l of maxRaw) {
      if (/^max bounty caps?:?$/i.test(l)) continue;
      if (l.length > 75 || /\b(since|because|tested|require|note|amazing|stack)/i.test(l)) {
        notes.push(l);
      } else {
        maxCaps.push(`• ${highlightNums(l)}`);
      }
    }

    embed.addFields(
      {
        name: '💥 Fruit Damage',
        value: dmgLines.join('\n').slice(0, 1024) || '-',
        inline: false,
      },
      {
        name: '📈 No Bounty Stat Caps',
        value: noBountyLines.join('\n').slice(0, 1024) || '-',
        inline: false,
      },
      {
        name: '🏴‍☠️ Max Bounty Stat Caps',
        value: maxCaps.join('\n').slice(0, 1024) || '_Như trên / Không có_',
        inline: false,
      },
    );
    if (notes.length) {
      embed.addFields({
        name: '📝 Ghi chú',
        value: notes.map((n) => `> ${n}`).join('\n').slice(0, 1024),
        inline: false,
      });
    }
  } else if (category === 'weapon') {
    const fmt = (txt) =>
      String(txt || '-')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => `• ${l}`)
        .join('\n')
        .slice(0, 1024) || '-';

    const baseCap = item.noBountyCaps?.find((c) => /^\d/.test(c));
    const m1Text = baseCap ? `${baseCap} - ${formatCell(item.m1Damage)}` : formatCell(item.m1Damage);
    const buffLines = (item.noBountyCaps || []).filter((c) => c !== baseCap).map((c) => `• ${c}`);
    const m1Value = [`\`${m1Text}\``, ...buffLines].join('\n').slice(0, 1024);

    embed.addFields(
      { name: '💥 M1 Damage', value: m1Value, inline: false },
      { name: '⚔️ Skill Name & Damage', value: fmt(item.skillDamage), inline: false },
      { name: '📊 Cap Indicator', value: fmt(item.capIndicator), inline: false },
    );
  } else if (category === 'meta') {
    if (item.note) embed.setDescription(`> *${formatCell(item.note)}*`);
    for (const s of item.slots.slice(0, 25)) {
      embed.addFields({
        name: `🛡️ ${s.slot}`.slice(0, 256),
        value: `**Recommended:**\n${s.recommended}\n\n**Stats:**\n${s.stats}`.slice(0, 1024),
        inline: false,
      });
    }
  }

  return embed;
}

export async function handleStatSelectMenu(interaction) {
  if (!interaction.customId.startsWith('stat_select:')) return false;
  const [, category, pageStr] = interaction.customId.split(':');
  const index = Number(interaction.values[0]);

  const data = await getStatData();
  const items = data[category] || [];
  const item = items[index];
  if (!item) {
    await interaction.reply({ content: '❌ Không tìm thấy mục này.', flags: MessageFlags.Ephemeral });
    return true;
  }

  const detailEmbed = buildStatDetailEmbed(category, item);
  const prompt = await buildCategoryPrompt(category, Number(pageStr) || 0);
  await interaction.update({
    embeds: [detailEmbed],
    components: prompt.components,
  });
  return true;
}

export async function handleStatButton(interaction) {
  if (!interaction.customId.startsWith('stat_')) return false;
  const [action, category, pageStr] = interaction.customId.split(':');
  const page = Number(pageStr) || 0;

  if (action === 'stat_refresh') {
    await getStatData(true);
  }

  const prompt = await buildCategoryPrompt(category, page);
  await interaction.update(prompt);
  return true;
}

export async function handleStatAutocomplete(interaction) {
  const category = interaction.options.getString('category') || 'fighting_style';
  const focused = (interaction.options.getFocused() || '').toLowerCase();
  const data = await getStatData().catch(() => ({}));
  const items = data[category] || [];
  const filtered = items
    .filter((it) => it.name.toLowerCase().includes(focused))
    .slice(0, 25)
    .map((it) => ({ name: it.name.slice(0, 100), value: it.name.slice(0, 100) }));
  await interaction.respond(filtered);
}
