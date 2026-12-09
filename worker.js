/**
 * Daily AI & Tech News Briefing - Cloudflare Worker (free, no credit card)
 * - Cron: sends digest 3x/day (8:00 AM, 12:00 PM, 5:00 PM IST)
 * - Telegram webhook: send /news to the bot to get a digest on demand
 *
 * Required secrets (Worker Settings > Variables and Secrets):
 *   OPENROUTER_API_KEY  - OpenRouter API key
 *   TELEGRAM_BOT_TOKEN  - Telegram bot token
 *   TELEGRAM_CHAT_ID    - Your Telegram chat id (e.g. 743724530)
 *   WEBHOOK_SECRET      - Random string used in webhook URL path
 * Optional:
 *   OPENROUTER_MODEL    - default: openai/gpt-4o-mini
 */

const FEEDS = [
  // Direct source feeds
  "https://techcrunch.com/category/artificial-intelligence/feed/",
  "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml",
  "https://hnrss.org/frontpage",
  "https://news.ycombinator.com/rss",
  "https://venturebeat.com/category/ai/feed/",
  "https://arstechnica.com/ai/feed/",
  "https://www.technologyreview.com/topic/artificial-intelligence/feed",
  "https://www.wired.com/feed/tag/ai/latest/rss",
  "https://export.arxiv.org/rss/cs.AI",
  // Google News fallbacks (reliable from Cloudflare; covers the same sites when direct feeds block bots)
  "https://news.google.com/rss/search?q=site:techcrunch.com+(AI+OR+artificial+intelligence)+when:2d&hl=en-US&gl=US&ceid=US:en",
  "https://news.google.com/rss/search?q=site:theverge.com+(AI+OR+artificial+intelligence)+when:2d&hl=en-US&gl=US&ceid=US:en",
  "https://news.google.com/rss/search?q=site:venturebeat.com+(AI+OR+artificial+intelligence)+when:2d&hl=en-US&gl=US&ceid=US:en",
  "https://news.google.com/rss/search?q=(artificial+intelligence+OR+%22AI+model%22+OR+LLM)+when:1d&hl=en-US&gl=US&ceid=US:en",
];

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runBriefing(env, { source: "cron", chatId: env.TELEGRAM_CHAT_ID, silentIfEmpty: true }));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return new Response("OK - news briefing worker. POST Telegram webhook to /telegram/<WEBHOOK_SECRET> or GET /run?secret=<WEBHOOK_SECRET>", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (request.method === "GET" && url.pathname === "/run") {
      if (!env.WEBHOOK_SECRET || url.searchParams.get("secret") !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const result = await runBriefing(env, { source: "manual", chatId: env.TELEGRAM_CHAT_ID, silentIfEmpty: false });
      return json(result);
    }

    if (request.method === "POST" && url.pathname === `/telegram/${env.WEBHOOK_SECRET}`) {
      let update;
      try { update = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }

      const msg = update.message || update.edited_message;
      const chatId = msg?.chat?.id;
      const text = (msg?.text || "").trim();

      if (!chatId || String(chatId) !== String(env.TELEGRAM_CHAT_ID)) {
        return json({ ok: true, ignored: "unauthorized chat" });
      }

      const t = text.toLowerCase();
      const wantsNews = !t || t === "/start" || t === "/news" || t === "/briefing" || t.includes("news") || t.includes("briefing");
      if (!wantsNews) {
        await sendTelegram(env, chatId, "Send /news to get the latest AI & tech briefing.");
        return json({ ok: true });
      }

      await sendTelegram(env, chatId, "⏳ Fetching latest AI & tech news...");
      const result = await runBriefing(env, { source: "telegram", chatId, silentIfEmpty: false });
      return json({ ok: true, result });
    }

    return new Response("Not found", { status: 404 });
  },
};

async function runBriefing(env, { source, chatId, silentIfEmpty }) {
  try {
    const items = await fetchAllItems();
    console.log(`[${source}] fetched ${items.length} fresh items`);
    if (items.length === 0) {
      if (silentIfEmpty) return { ok: true, sent: false, reason: "no fresh items" };
      await sendTelegram(env, chatId, "⚡️ Daily AI & Tech Briefing\n\nNo new AI/tech articles found in the last 24 hours. Everything quiet today!");
      return { ok: true, sent: true, empty: true };
    }
    const digest = await buildDigest(env, items);
    await sendTelegram(env, chatId, digest);
    const byHost = {};
    for (const it of items) { try { const h=new URL(it.link).hostname.replace(/^www\./,''); byHost[h]=(byHost[h]||0)+1; } catch {} }
    return { ok: true, sent: true, items: items.length, chars: digest.length, sources: byHost };
  } catch (err) {
    console.error("briefing error:", err);
    if (!silentIfEmpty && chatId) await sendTelegram(env, chatId, `⚠️ News briefing failed: ${String(err).slice(0, 300)}`);
    return { ok: false, error: String(err) };
  }
}

async function fetchAllItems() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const seenTitles = new Set();
  const seenUrls = new Set();
  const items = [];
  const results = await Promise.allSettled(FEEDS.map(async (url) => {
    // 1) Try direct fetch first (works for ArXiv, HN, some others)
    try {
      const res = await fetch(url, {
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; NewsBriefingBot/1.0; +https://github.com/darshan192004/n8n-ai-news-automation)",
          "accept": "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
        },
        redirect: "follow",
      });
      if (res.ok) {
        const parsed = parseFeed(await res.text());
        if (parsed.length > 0) return parsed;
      } else {
        console.error(`direct feed ${res.status}: ${url}`);
      }
    } catch (e) {
      console.error(`direct feed error: ${url} ${e}`);
    }

    // 2) Fallback via rss2json public API (bypasses Cloudflare/datacenter bot blocks on sites like TechCrunch/VentureBeat)
    const proxy = `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(url)}`;
    const pr = await fetch(proxy, { headers: { "accept": "application/json" } });
    if (!pr.ok) throw new Error(`rss2json ${pr.status} for ${url}`);
    const data = await pr.json();
    if (data.status !== "ok" || !Array.isArray(data.items)) {
      throw new Error(`rss2json bad response for ${url}: ${JSON.stringify(data).slice(0, 200)}`);
    }
    return data.items.map((it) => ({
      title: it.title || "",
      link: it.link || it.guid || "",
      summary: it.description || it.content || "",
      publishedAt: it.pubDate || it.created || "",
    }));
  }));
  for (const r of results) {
    if (r.status !== "fulfilled") { console.error("feed failed:", r.reason); continue; }
    for (const entry of r.value) {
      const title = cleanText(entry.title);
      const link = (entry.link || "").trim();
      const summary = cleanText(entry.summary).slice(0, 400);
      const ts = entry.publishedAt ? Date.parse(entry.publishedAt) : NaN;
      if (!title || !link) continue;
      if (!Number.isNaN(ts) && ts < cutoff) continue;
      const normTitle = title.toLowerCase().replace(/\s+/g, " ").trim();
      if (seenTitles.has(normTitle) || seenUrls.has(link)) continue;
      seenTitles.add(normTitle); seenUrls.add(link);
      items.push({ title, link, summary, publishedAt: Number.isNaN(ts) ? "" : new Date(ts).toISOString(), _ts: Number.isNaN(ts) ? 0 : ts });
    }
  }
  items.sort((a, b) => b._ts - a._ts);
  for (const it of items) delete it._ts;

  // Balance sources so one feed (e.g. ArXiv/Google News) doesn't dominate
  const buckets = new Map();
  for (const it of items) {
    let host = "other";
    try { host = new URL(it.link).hostname.replace(/^www\./, ""); } catch {}
    // normalize common hosts
    if (host.includes("news.google.com")) host = "news.google.com";
    if (host.endsWith("arxiv.org")) host = "arxiv.org";
    if (!buckets.has(host)) buckets.set(host, []);
    buckets.get(host).push(it);
  }

  const preferredOrder = [
    "techcrunch.com","theverge.com","venturebeat.com","arstechnica.com",
    "technologyreview.com","wired.com","news.ycombinator.com","hnrss.org",
    "arxiv.org","news.google.com"
  ];
  const hosts = [...buckets.keys()].sort((a,b) => {
    const ia = preferredOrder.findIndex(p => a.includes(p)); 
    const ib = preferredOrder.findIndex(p => b.includes(p));
    return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
  });

  const mixed = [];
  const maxPerHost = 3;
  const usedPerHost = {};
  let added = true;
  while (mixed.length < 20 && added) {
    added = false;
    for (const h of hosts) {
      const arr = buckets.get(h) || [];
      const used = usedPerHost[h] || 0;
      if (used >= arr.length || used >= maxPerHost) continue;
      mixed.push(arr[used]);
      usedPerHost[h] = used + 1;
      added = true;
      if (mixed.length >= 20) break;
    }
  }

  // If still short, fill remaining by recency
  if (mixed.length < 15) {
    const seen = new Set(mixed.map(i => i.link));
    for (const it of items) {
      if (seen.has(it.link)) continue;
      mixed.push(it); seen.add(it.link);
      if (mixed.length >= 20) break;
    }
  }

  return mixed.slice(0, 20);
}

function parseFeed(xml) {
  const items = [];
  const rssItems = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of rssItems) items.push(parseBlock(block, "rss"));
  if (rssItems.length === 0) {
    const atomEntries = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
    for (const block of atomEntries) items.push(parseBlock(block, "atom"));
  }
  return items;
}

function parseBlock(block, kind) {
  const title = getTag(block, "title");
  let link = getTag(block, "link");
  if (!link && kind === "atom") {
    const m = block.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i);
    link = m ? m[1] : "";
  }
  if (kind === "atom") {
    const alt = block.match(/<link\b[^>]*\brel=["']alternate["'][^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i)
      || block.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']alternate["'][^>]*\/?>/i);
    if (alt) link = alt[1];
  }
  const summary = getTag(block, "description") || getTag(block, "summary") || getTag(block, "content:encoded") || getTag(block, "content");
  const publishedAt = getTag(block, "pubDate") || getTag(block, "published") || getTag(block, "updated") || getTag(block, "dc:date");
  return { title, link, summary, publishedAt };
}

function getTag(xml, tag) {
  const safe = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<${safe}\\b[^>]*>([\\s\\S]*?)<\\/${safe}>`, "i");
  const m = xml.match(re);
  if (!m) return "";
  let val = m[1].trim();
  const cdata = val.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i);
  if (cdata) val = cdata[1];
  return decodeEntities(val).trim();
}

function decodeEntities(str) {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
}

function cleanText(str) {
  return decodeEntities(String(str || "")).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function shortLink(raw) {
  try {
    const u = new URL(raw);
    // Drop tracking/query params to keep links short (keep essential ones)
    u.search = "";
    u.hash = "";
    // remove common trailing index
    let s = u.toString();
    if (s.length > 120) s = s.slice(0, 117) + "...";
    return s;
  } catch {
    return String(raw || "").slice(0, 120);
  }
}

async function resolveGoogleNewsLinks(items) {
  // Resolve Google News redirect URLs to real article URLs (keeps messages short/useful)
  const out = [];
  for (const it of items) {
    let link = it.link || "";
    if (/^https?:\/\/news\.google\.com\//i.test(link)) {
      try {
        const r = await fetch(link, { redirect: "follow", headers: { "user-agent": "Mozilla/5.0 (compatible; NewsBriefingBot/1.0)" } });
        if (r.url && !/news\.google\.com/i.test(r.url)) link = r.url;
      } catch (e) {
        // keep original
      }
    }
    out.push({ ...it, link: shortLink(link) });
  }
  return out;
}

async function buildDigest(env, items) {
  const today = new Date().toLocaleDateString("en-US", { timeZone: "Asia/Kolkata", year: "numeric", month: "long", day: "numeric" });
  const cleanItems = (await resolveGoogleNewsLinks(items)).map(({ title, link, publishedAt }) => ({ title, link, publishedAt }));

  const system = `You are a Senior Tech & AI News Editor. You receive a JSON array of news items (title, link, publishedAt) from the last 24 hours.
Task:
1. Group overlapping/duplicate stories about the same announcement.
2. Pick the top 8-10 most impactful AI/tech developments.
3. Write a SHORT Telegram digest.

Format (strict):
- First line: "🤖 AI & Tech News — ${today} (IST)"
- Then one line per story: "• <headline> — <link>"
- Headlines only (no explanations, no summaries, no bold, no extra text).
- Use the provided link as-is (do not replace with RSS links).
- Keep total under 3500 characters.

Output only the digest.`;

  const model = env.OPENROUTER_MODEL || "openai/gpt-4o-mini";
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.OPENROUTER_API_KEY}`, "Content-Type": "application/json", "HTTP-Referer": "https://news-briefing.worker", "X-Title": "n8n News Briefing" },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: JSON.stringify(cleanItems) }
      ],
      max_tokens: 700,
      temperature: 0.3,
    }),
  });
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 400)}`);
  const data = await res.json();
  let content = data?.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error(`Empty LLM response: ${JSON.stringify(data).slice(0, 400)}`);
  // Hard cap for Telegram message limit
  if (content.length > 3900) content = content.slice(0, 3890) + "\n…";
  return content;
}

async function sendTelegram(env, chatId, text) {
  // Telegram limit is 4096 chars per message; split if needed
  const chunks = [];
  let remaining = String(text || "");
  while (remaining.length > 0) {
    if (remaining.length <= 4000) { chunks.push(remaining); break; }
    let cut = remaining.lastIndexOf("\n", 4000);
    if (cut < 1000) cut = 4000;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).trimStart();
  }

  let last;
  for (const chunk of chunks.slice(0, 3)) { // max 3 messages
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: String(chatId), text: chunk, disable_web_page_preview: true }),
    });
    const body = await res.text();
    if (!res.ok) { console.error("Telegram error:", body); throw new Error(`Telegram ${res.status}: ${body.slice(0, 300)}`); }
    last = JSON.parse(body);
  }
  return last;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
