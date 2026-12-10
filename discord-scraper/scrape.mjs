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

        const pageDebug = await page.evaluate(() => {
          const title = document.title || "";
          const bodyLen = (document.body?.innerText || "").trim().length;
          return { title, bodyLen };
        });
        console.log(`Page loaded -> title: "${pageDebug.title}", textLen: ${pageDebug.bodyLen}`);

        const rawItems = await page.evaluate((cat) => {
          // Try explicit card containers first; fallback to containers holding a JOIN link or server link
          let cards = Array.from(
            document.querySelectorAll(
              ".server-card, [class*='server-card'], [class*='server-box'], article, .card"
            )
          );

          if (cards.length === 0) {
            const joinEls = Array.from(document.querySelectorAll("a, button")).filter((el) =>
              /^\s*join\b/i.test((el.innerText || "").trim())
            );
            const containers = new Set();
            for (const j of joinEls) {
              const box = j.closest("div, section, li, article");
              if (box && (box.innerText || "").trim().length > 20) {
                containers.add(box);
              }
            }
            cards = Array.from(containers);
          }

          return cards.map((card) => {
            const fullText = (card.innerText || "").trim();
            const lines = fullText
              .split("\n")
              .map((l) => l.replace(/\s+/g, " ").trim())
              .filter(Boolean);

            const joinEl =
              card.querySelector("a[href*='/server/'], a[href*='discord.gg'], a[href*='discord.com/invite'], a") ||
              null;
            const href = joinEl ? joinEl.getAttribute("href") : "";
            const fullLink =
              href && href !== "#"
                ? href.startsWith("http")
                  ? href
                  : `https://disboard.org${href}`
                : null;

            const nameEl = card.querySelector(
              ".server-name, [class*='server-name'], h2, h3, h4, strong"
            );
            const name = nameEl
              ? nameEl.innerText.replace(/\s+/g, " ").trim()
              : lines.find((l) => !/^\d+[KMB]?$/i.test(l) && !/ago$/i.test(l) && !/^join\b/i.test(l)) || "";

            const descEl = card.querySelector(
              ".server-description, [class*='server-description'], [class*='description'], p"
            );
            const about = descEl
              ? descEl.innerText.replace(/\s+/g, " ").trim()
              : lines
                  .filter(
                    (l) =>
                      l !== name &&
                      !/^\d+[KMB]?$/i.test(l) &&
                      !/ago$/i.test(l) &&
                      !/^join\b/i.test(l) &&
                      l !== l.toUpperCase()
                  )
                  .join(" ");

            const pillEls = Array.from(
              card.querySelectorAll("[class*='tag'], [class*='badge'], [class*='pill'], span, a")
            );
            const extractedTags = pillEls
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
                  !/^\d+[kmb]?$/i.test(t) &&
                  !t.includes("ago") &&
                  !t.startsWith("join")
              );

            const countLine = lines.find((l) => /^\d[\d,.]*[KMB]?\b/i.test(l));
            const memberMatch = (countLine || fullText).match(/\b(\d[\d,.]*[KMB]?)\b/i);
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

        console.log(`Found ${rawItems.length} raw card candidates on page ${p}`);

        let pageAdded = 0;

        for (const item of rawItems) {
          const name = cleanText(item.name);
          const about = cleanText(item.about);
          const link = item.link ? cleanText(item.link) : null;

          if (!name && !link) continue;

          const combinedCheck = `${name} ${about} ${category} ${(item.extractedTags || []).join(" ")}`;
          if (isBlocked(combinedCheck)) continue;

          const dedupKey = (link || `${category}:${name}`).toLowerCase();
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
                .filter((w) => w.length >= 3)
            ])
          ).slice(0, 15);

          const record = {
            id: `${category}-${slug || masterData.length + 1}`,
            name: name || null,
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
    
