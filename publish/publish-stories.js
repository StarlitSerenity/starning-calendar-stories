/*
 * 每日限時動態自動發布：IG 限動 + FB 粉絲團限動（官方 Graph API）。
 *
 *   node publish/publish-stories.js                      試跑：印出「今天」會發什麼，不發
 *   node publish/publish-stories.js --date 2027-01-01    指定日期試跑
 *   node publish/publish-stories.js --check-url          試跑並檢查圖片網址能不能打開
 *   node publish/publish-stories.js --publish            真的發（IG + FB）
 *   node publish/publish-stories.js --publish --platform ig   只發 IG（或 fb）
 *
 * 預設「試跑」。只有明確加 --publish 才會對外發布。
 * 已成功發過的 日期×平台 記在 publish/posted.json，重跑不會重複發（--force 可略過）。
 *
 * 設定：publish/config.json（圖片公開網址）、.env（權杖，別進版控）。見 publish/README.md。
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
const LOG_PATH = path.join(__dirname, "posted.json");

// ── .env（不用額外套件）────────────────────────────────────────
function loadEnv() {
  const p = path.join(__dirname, ".env");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

function args() {
  const a = process.argv.slice(2);
  const get = (k) => (a.includes(k) ? a[a.indexOf(k) + 1] : null);
  return {
    publish: a.includes("--publish"),
    force: a.includes("--force"),
    ignoreStart: a.includes("--ignore-start"),
    checkUrl: a.includes("--check-url"),
    date: get("--date"),
    platform: get("--platform") || "both",
  };
}

/** 台灣時區的今天（YYYY-MM-DD），不依賴主機時區。 */
function todayTaipei() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei" }).format(new Date());
}

const readLog = () => (fs.existsSync(LOG_PATH) ? JSON.parse(fs.readFileSync(LOG_PATH, "utf8")) : {});
const writeLog = (log) => fs.writeFileSync(LOG_PATH, JSON.stringify(log, null, 2));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Graph API 呼叫；網路錯誤／5xx／Meta 標示可重試（is_transient）的錯誤自動重試 3 次。 */
async function graph(method, endpoint, params) {
  const url = `https://graph.facebook.com/${CONFIG.graphVersion}/${endpoint}`;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const body = new URLSearchParams(params);
      const res = await fetch(method === "GET" ? `${url}?${body}` : url, {
        method,
        ...(method === "GET" ? {} : { body }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.error) {
        const err = new Error(`Graph API ${endpoint} 失敗：${JSON.stringify(json.error || json)}`);
        err.retry = res.status >= 500 || json.error?.is_transient === true;
        throw err;
      }
      return json;
    } catch (e) {
      lastErr = e;
      // 最後的「發布」那一步不重試：萬一第一次其實成功了，重試會變成重複發。
      const finalStep = /media_publish$|photo_stories$/.test(endpoint);
      const retryable = !finalStep && e.retry !== false; // 網路例外（沒有 retry 欄位）也重試
      if (!retryable || attempt === 3) break;
      console.log(`　… ${endpoint} 第 ${attempt} 次失敗，${attempt * 10} 秒後重試：${e.message.slice(0, 120)}`);
      await sleep(attempt * 10000);
    }
  }
  throw lastErr;
}

/** 唯讀自檢：只問 Meta「token 還有效嗎、抓得到粉專與 IG 嗎」，不會發任何東西。 */
async function preflight(platforms) {
  const { FB_PAGE_ID, IG_USER_ID, META_PAGE_TOKEN } = process.env;
  if (!META_PAGE_TOKEN) return;
  try {
    if (platforms.includes("fb") && FB_PAGE_ID) {
      const r = await graph("GET", FB_PAGE_ID, { fields: "name", access_token: META_PAGE_TOKEN });
      console.log(`自檢 FB　✓ 粉專「${r.name}」token 有效`);
      const me = await graph("GET", "me", { fields: "id", access_token: META_PAGE_TOKEN });
      console.log(`自檢 FB　token 類型：${me.id === FB_PAGE_ID ? "粉專 token" : "使用者 token（發 FB 時會自動換成粉專 token）"}`);
    }
    if (platforms.includes("ig") && IG_USER_ID) {
      const r = await graph("GET", IG_USER_ID, { fields: "username", access_token: META_PAGE_TOKEN });
      console.log(`自檢 IG　✓ @${r.username} 抓得到`);
    }
  } catch (e) {
    console.error(`自檢 ✗ ${e.message}`);
  }
}

// ── IG 限動：建立容器 → 等處理完 → 發布 ────────────────────────
async function postIgStory(imageUrl) {
  const { IG_USER_ID, META_PAGE_TOKEN } = process.env;
  const created = await graph("POST", `${IG_USER_ID}/media`, {
    image_url: imageUrl,
    media_type: "STORIES",
    access_token: META_PAGE_TOKEN,
  });
  for (let i = 0; i < 20; i++) {
    const st = await graph("GET", created.id, { fields: "status_code", access_token: META_PAGE_TOKEN });
    if (st.status_code === "FINISHED") break;
    if (st.status_code === "ERROR" || st.status_code === "EXPIRED") throw new Error(`IG 容器狀態 ${st.status_code}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
  const pub = await graph("POST", `${IG_USER_ID}/media_publish`, {
    creation_id: created.id,
    access_token: META_PAGE_TOKEN,
  });
  return pub.id;
}

// ── FB 粉絲團限動：先上傳（不公開）→ photo_stories ─────────────
/** FB 要「以粉專本人身分」發布。若 Secret 放的是使用者 token，向 Meta 換出這個粉專的 token；本來就是粉專 token 則原樣使用。 */
async function fbPageToken() {
  const { FB_PAGE_ID, META_PAGE_TOKEN } = process.env;
  try {
    const r = await graph("GET", FB_PAGE_ID, { fields: "access_token", access_token: META_PAGE_TOKEN });
    return r.access_token || META_PAGE_TOKEN;
  } catch (e) {
    console.log(`　… 換粉專 token 失敗，改用原 token：${e.message.slice(0, 100)}`);
    return META_PAGE_TOKEN;
  }
}

async function postFbStory(imageUrl) {
  const { FB_PAGE_ID } = process.env;
  const token = await fbPageToken();
  const photo = await graph("POST", `${FB_PAGE_ID}/photos`, {
    url: imageUrl,
    published: "false",
    access_token: token,
  });
  const story = await graph("POST", `${FB_PAGE_ID}/photo_stories`, {
    photo_id: photo.id,
    access_token: token,
  });
  return story.post_id || story.id || JSON.stringify(story);
}

async function main() {
  loadEnv();
  const o = args();
  const date = o.date || todayTaipei();
  const year = date.slice(0, 4);

  const storiesDir = process.env.STORIES_DIR ? path.resolve(process.env.STORIES_DIR) : path.join(ROOT, "out", "stories");
  const file = path.join(storiesDir, `${date}.png`);
  const imageUrl = `${CONFIG.imageBaseUrl.replace(/\/$/, "")}/${date}.png`;
  const platforms = o.platform === "both" ? ["ig", "fb"] : [o.platform];

  console.log(`日期　${date}（台灣時區）　模式　${o.publish ? "★ 真的發布" : "試跑（不發）"}`);
  console.log(`本機圖　${file}  ${fs.existsSync(file) ? "✓" : "✗ 找不到（本機要先 render-stories；雲端要先把圖 sync 上去）"}`);
  console.log(`公開網址　${imageUrl}`);
  if (!fs.existsSync(file)) process.exit(1);

  // 起始日保護：還沒到自動發布起始日就不發（避免跟已手動排程的限動重複）
  if (CONFIG.startDate && date < CONFIG.startDate) {
    console.log(`自動發布起始日　${CONFIG.startDate}（${date} 早於起始日）${o.ignoreStart ? "　→ 已加 --ignore-start，視為測試" : ""}`);
    if (o.publish && !o.ignoreStart) {
      console.log("→ 略過，不發布（那幾天你已手動排程）。要測試真發請加 --ignore-start。");
      return;
    }
  }

  if (o.checkUrl || o.publish) {
    try {
      const r = await fetch(imageUrl, { method: "HEAD" });
      console.log(`網址檢查　HTTP ${r.status} ${r.headers.get("content-type") || ""}`);
      if (!r.ok) throw new Error("圖片網址打不開");
    } catch (e) {
      console.error(`✗ ${e.message}：IG／FB 是自己去抓這個網址，打不開就發不出去。`);
      if (o.publish) process.exit(1);
    }
  }

  await preflight(platforms);

  const need = { ig: ["IG_USER_ID", "META_PAGE_TOKEN"], fb: ["FB_PAGE_ID", "META_PAGE_TOKEN"] };
  const log = readLog();
  let failed = false;

  for (const p of platforms) {
    const label = p === "ig" ? "IG 限動" : "FB 限動";
    const missing = need[p].filter((k) => !process.env[k]);
    const done = log[date]?.[p];

    if (done && !o.force) { console.log(`${label}　已發過（${done.at}），略過`); continue; }
    if (!o.publish) {
      console.log(`${label}　將發出這張圖${missing.length ? `　（尚缺設定：${missing.join("、")}）` : "　（設定齊全）"}`);
      continue;
    }
    if (missing.length) { console.error(`✗ ${label}　缺設定：${missing.join("、")}`); failed = true; continue; }

    try {
      const id = p === "ig" ? await postIgStory(imageUrl) : await postFbStory(imageUrl);
      (log[date] ||= {})[p] = { id, at: new Date().toISOString() };
      writeLog(log);
      console.log(`✓ ${label}　已發布（${id}）`);
    } catch (e) {
      console.error(`✗ ${label}　${e.message}`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
