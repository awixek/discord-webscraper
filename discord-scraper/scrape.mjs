import fs from "fs";
import path from "path";
import { chromium } from "playwright";

const baseDir = path.resolve("discord-scraper");
const configPath = path.join(baseDir, "targets.json");
const outDir = path.join(baseDir, "output");
const stateDir = path.join(baseDir, "state");

fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const maxPages = config.maxPagesPerTarget || 1;
const delayMs = config.delayMs || 3000;
const blockedKeywords = (config.blockedKeywords || []).map((k) => k.toLowerCase());
const categoryMap = config.categoryMap || {};

const seenFile = path.join(stateDir, "seen_links.json");
const masterFile = path.join(outDir, "all_servers.json");

function readJsonArray(filePath) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function cleanText(str) {
  return String(str || "")
    .replace(/\s+/g, " ")
    .trim();
}

function makeSlug(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function parseMemberCount(rawStr) {
  if (!rawStr) return null;
  const cleaned = String(rawStr).trim().toUpperCase().replace(/,/g, "");
  const match = cleaned.match(/^([\d.]+)([KMB])?$/);
  if (!match) return null;
  const num = parseFloat(match[1]);
  if (Number.isNaN(num)) return null;
  const mult =
    match[2] === "K" ? 1000 : match[2] === "M" ? 1000000 : match[2] === "B" ? 1e9 : 1;
  return Math.round(num * mult);
}

function isBlocked(textBlob) {
  const lower = textBlob.toLowerCase();
  return blockedKeywords.some((kw) => kw && lower.includes(kw));
}

function isJunkName(name) {
  const s = cleanText(name);
  if (!s || s.length < 2) return true;
  // Reject pure numbers or member counts like "20,025" or "440"
  if (/^[\d,\s.]+[KMB]?$/i.test(s)) return true;
  if (/^(company|about|home|search|login|register|discord servers)$/i.test(s)) return true;
  return false;
}

function normalizeUrl(rawHref) {
  if (!rawHref) return null;
  const h = String(rawHref).trim();
  if (!h || h === "#" || h.startsWith("javascript:") || h.startsWith("mailto:")) return null;
  let full = h.startsWith("http")
    ? h
    : `https://discordservers.com${h.startsWith("/") ? "" : "/"}${h}`;
  // Reject root/about/tag/login pages as server links
  try {
    const u = new URL(full);
    const p = u.pathname.replace(/\/+$/, "");
    if (!p || p === "/about" || p === "/login" || p === "/register" || p.startsWith("/tag/")) {
      return null;
    }
    return u.toString();
  } catch {
    return null;
  }
}

function getCategoryFileName(category) {
  const normalized = cleanText(category).toLowerCase();
  return categoryMap[normalized] || "other.json";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const seenList = readJsonArray(seenFile);
const seenSet = new Set(seenList.map((x) => String(x).toLowerCase()));
const masterData = readJsonArray(masterFile);

const categoryBuffers = new Map();
function getCategoryBuffer(fileName) {
  if (!categoryBuffers.has(fileName)) {
    const fullPath = path.join(outDir, fileName);
    categoryBuffers.set(fileName, {
      filePath: fullPath,
      items: readJsonArray(fullPath),
      dirty: false
    });
  }
  return categoryBuffers.get(fileName);
}

let masterDirty = false;
let seenDirty = false;
let totalAdded = 0;

const browser = await chromium.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-setuid-sandbox"]
});

const context = await browser.newContext({
  userAgent:
    "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
});

const page = await context.newPage();

try {
  for (const target of config.targets || []) {
    const category = cleanText(target.category || "other").toLowerCase();
    const targetFileName = getCategoryFileName(category);
    const catStore = getCategoryBuffer(targetFileName);

    for (let p = 1; p <= maxPages; p++) {
      const baseUrl = String(target.url || "").replace(/\/+$/, "");
      if (!baseUrl) continue;
      const pageUrl = p === 1 ? baseUrl : `${baseUrl}?page=${p}`;

      console.log(`Fetching [${category} -> ${targetFileName}] page ${p}: ${pageUrl}`);

      try {
        await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
        await sleep(delayMs);

        const pageInfo = await page.evaluate(() => ({
          title: document.title || "",
          textLen: (document.body?.innerText || "").trim().length
        }));
        console.log(`Page loaded -> title: "${pageInfo.title}", textLen: ${pageInfo.textLen}`);

        const rawItems = await page.evaluate((cat) => {
          // Server cards on discordservers.com show "<N> members"
          const candidates = Array.from(
            document.querySelectorAll("div, article, li, section, a")
          ).filter((el) => {
            const txt = (el.innerText || "").trim();
            if (txt.length < 15 || txt.length > 2500) return false;
            return /\b\d[\d,.]*[KMB]?\s+members?\b/i.test(txt);
          });

          const leafCards = candidates.filter((el) => {
            return !candidates.some((other) => other !== el && el.contains(other));
          });

          return leafCards.map((card) => {
            const fullText = (card.innerText || "").trim();
            const lines = fullText
              .split("\n")
              .map((l) => l.replace(/\s+/g, " ").trim())
              .filter(Boolean);

            // Find best link inside card, parent <a>, or data-* attributes
            const parentLink = card.closest?.("a[href]");
            const innerLinks = Array.from(card.querySelectorAll("a[href]"));
            const preferredInner =
              innerLinks.find((a) =>
                /\/(server|servers|join|invite)\b/i.test(a.getAttribute("href") || "")
              ) || innerLinks[0];

            const attrHref =
              card.getAttribute("data-href") ||
              card.getAttribute("data-url") ||
              card.querySelector("[data-href], [data-url]")?.getAttribute("data-href") ||
              card.querySelector("[data-url]")?.getAttribute("data-url") ||
              "";

            const onclickStr =
              card.getAttribute("onclick") ||
              card.querySelector("[onclick]")?.getAttribute("onclick") ||
              "";
            const onclickMatch = onclickStr.match(/['"](https?:\/\/[^'"]+|\/[^'"]+)['"]/);

            const href =
              (preferredInner && preferredInner.getAttribute("href")) ||
              (parentLink && parentLink.getAttribute("href")) ||
              attrHref ||
              (onclickMatch ? onclickMatch[1] : "") ||
              "";

            const memberMatch = fullText.match(/\b(\d[\d,.]*[KMB]?)\s+members?\b/i);
            const members = memberMatch ? memberMatch[1] : null;

            const headingEl = card.querySelector("h1, h2, h3, h4, [class*='title'], [class*='name']");
            let name = headingEl ? headingEl.innerText.replace(/\s+/g, " ").trim() : "";

            if (!name) {
              name =
                lines.find(
                  (l) =>
                    !/limited info/i.test(l) &&
                    !/\bmembers?\b/i.test(l) &&
                    !/^no description yet\.?$/i.test(l) &&
                    !/^[\d,\s.]+[KMB]?$/i.test(l) &&
                    l.length >= 2 &&
                    l.length <= 120
                ) || "";
            }

            const tagEls = Array.from(
              card.querySelectorAll("[class*='tag'], [class*='badge'], [class*='pill'], span, a")
            );
            const extractedTags = tagEls
              .map((el) =>
                el.innerText
                  .replace(/^#/, "")
                  .replace(/\s+/g, " ")
                  .trim()
                  .toLowerCase()
              )
              .filter(
                (t) =>
                  t &&
                  t.length >= 2 &&
                  t.length <= 25 &&
                  !/^[\d,.\s]+[kmb]?$/i.test(t) &&
                  !t.includes("member") &&
                  !t.includes("limited info") &&
                  !t.includes("no description")
              );

            const tagSet = new Set(extractedTags);

            const aboutLines = lines.filter((l) => {
              const low = l.toLowerCase();
              if (l === name) return false;
              if (/limited info/i.test(l)) return false;
              if (/^\d[\d,.]*[KMB]?\s+members?$/i.test(l)) return false;
              if (/^[\d,.\s]+[KMB]?$/i.test(l)) return false;
              if (tagSet.has(low) && l.length <= 25) return false;
              return true;
            });

            const about = aboutLines.join(" ").trim();

            return {
              category: cat,
              name,
              about,
              members,
              rawHref: href,
              extractedTags: Array.from(tagSet)
            };
          });
        }, category);

        console.log(`Found ${rawItems.length} raw card candidates on page ${p}`);

        let pageAdded = 0;

        for (const item of rawItems) {
          const name = cleanText(item.name);
          const about = cleanText(item.about);
          const link = normalizeUrl(item.rawHref);

          if (isJunkName(name)) continue;

          const combinedCheck = `${name} ${about} ${category} ${(item.extractedTags || []).join(" ")}`;
          if (isBlocked(combinedCheck)) continue;

          const dedupKey = (link || `${category}:${name}:${item.members || ""}`).toLowerCase();
          if (seenSet.has(dedupKey)) continue;

          seenSet.add(dedupKey);
          seenList.push(dedupKey);
          seenDirty = true;

          const slug = makeSlug(name || link);
          const tags = Array.from(
            new Set([
              category,
              ...(item.extractedTags || []),
              ...name
                .toLowerCase()
                .split(/[^a-z0-9]+/)
                .filter((w) => w.length >= 3 && !/^\d+$/.test(w))
            ])
          ).slice(0, 15);

          const record = {
            id: `${category}-${slug || masterData.length + 1}`,
            name,
            slug,
            category,
            tags,
            about,
            members: item.members || null,
            membersCount: parseMemberCount(item.members),
            link,
            scrapedAt: new Date().toISOString()
          };

          catStore.items.push(record);
          catStore.dirty = true;

          masterData.push(record);
          masterDirty = true;

          pageAdded++;
          totalAdded++;
        }

        console.log(`Added ${pageAdded} new servers from page ${p}`);
      } catch (err) {
        console.error(`Error on ${pageUrl}:`, err.message);
      }

      await sleep(delayMs);
    }
  }
} finally {
  await browser.close();
}

for (const [, store] of categoryBuffers.entries()) {
  if (store.dirty) {
    writeJson(store.filePath, store.items);
    console.log(`Updated ${store.filePath} (${store.items.length} total items)`);
  }
}

if (masterDirty) {
  writeJson(masterFile, masterData);
  console.log(`Updated ${masterFile} (${masterData.length} total items)`);
}

if (seenDirty) {
  writeJson(seenFile, seenList);
  console.log(`Updated ${seenFile} (${seenList.length} total seen links)`);
}

console.log(`Run complete. Total new servers added: ${totalAdded}`);
    
