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
const minAboutLength = config.minAboutLength || 10;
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
      const baseUrl = String(target.url || "").split("?")[0];
      if (!baseUrl) continue;
      const pageUrl = p === 1 ? target.url : `${baseUrl}?page=${p}`;

      console.log(`Fetching [${category} -> ${targetFileName}] page ${p}: ${pageUrl}`);

      try {
        await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
        await sleep(delayMs);

        const rawItems = await page.evaluate((cat) => {
          const cards = Array.from(
            document.querySelectorAll(".server-card, [class*='server-card'], .card")
          );

          return cards.map((card) => {
            const fullText = (card.innerText || "").trim();
            const lines = fullText
              .split("\n")
              .map((l) => l.replace(/\s+/g, " ").trim())
              .filter(Boolean);

            const linkEl =
              card.querySelector("a[href*='/server/']") ||
              card.querySelector("a[href]");
            const href = linkEl ? linkEl.getAttribute("href") : "";
            const fullLink = href
              ? href.startsWith("http")
                ? href
                : `https://disboard.org${href}`
              : null;

            const nameEl =
              card.querySelector(".server-name, h2, h3, a[href*='/server/']");
            const name = nameEl
              ? nameEl.innerText.replace(/\s+/g, " ").trim()
              : lines[0] || "";

            const descEl = card.querySelector(
              ".server-description, .description, p"
            );
            const about = descEl
              ? descEl.innerText.replace(/\s+/g, " ").trim()
              : lines.slice(1, 3).join(" ");

            const tagEls = Array.from(
              card.querySelectorAll("[class*='tag'], .badge, .chip")
            );
            const extractedTags = tagEls
              .map((el) =>
                el.innerText
                  .replace(/^#/, "")
                  .replace(/\s+/g, " ")
                  .trim()
                  .toLowerCase()
              )
              .filter((t) => t && t.length <= 30 && !/^\d+[kmb]?$/i.test(t));

            const memberMatch = fullText.match(/\b([\d,.]+[KMB]?)\b/i);
            const members = memberMatch ? memberMatch[1] : null;

            return {
              category: cat,
              name,
              about,
              members,
              link: fullLink,
              extractedTags
            };
          });
        }, category);

        let pageAdded = 0;

        for (const item of rawItems) {
          const name = cleanText(item.name);
          const about = cleanText(item.about);
          const link = item.link ? cleanText(item.link) : null;

          if (!name || !link) continue;
          if (about.length < minAboutLength) continue;

          const combinedCheck = `${name} ${about} ${category} ${(item.extractedTags || []).join(" ")}`;
          if (isBlocked(combinedCheck)) continue;

          const dedupKey = link.toLowerCase();
          if (seenSet.has(dedupKey)) continue;

          seenSet.add(dedupKey);
          seenList.push(link);
          seenDirty = true;

          const slug = makeSlug(name);
          const tags = Array.from(
            new Set([
              category,
              ...(item.extractedTags || []),
              ...name
                .toLowerCase()
                .split(/[^a-z0-9]+/)
                .filter((w) => w.length >= 3)
            ])
          ).slice(0, 12);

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
        if (pageAdded === 0 && p > 1) break;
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
