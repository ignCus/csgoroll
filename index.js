// index.js
const fetch = require('node-fetch');

// ---------- CONFIG (env) ----------
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const CHAT_ID = process.env.CHAT_ID || "";
// notify thresholds (comma separated) e.g. "40,60"
const NOTIFY_AT = (process.env.NOTIFY_AT || "40,60").split(",").map(x => parseInt(x,10)).filter(Boolean);

// polling interval (ms)
const POLL_MS = parseInt(process.env.POLL_MS || "3000", 10);

// CSGORoll persisted query details (seen earlier in your conversation)
const GRAPHQL_BASE = "https://router.csgoroll.com/graphql";
const PERSISTED_SHA = "7312f9b5c6445634182fac3f60356cd9b6fc8d506d3c6382b08c1625549a2e03"; // from earlier curl
// default variables: get recent rolls (we request 20)
const DEFAULT_VARS = { first: 20, orderBy: "ID_DESC" };

// ---------- STATE ----------
let lastRollId = null;
let greenStreak = 0;

// ---------- helper: send telegram ----------
async function sendTelegram(text) {
  if (!BOT_TOKEN || !CHAT_ID) {
    console.warn("Telegram token/ID not configured. Message skipped:", text);
    return;
  }

  const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: CHAT_ID,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true
      })
    });

    if (!res.ok) {
      const body = await res.text();
      console.error("Telegram API error:", res.status, body);
    }
  } catch (err) {
    console.error("Failed to send Telegram message:", err);
  }
}

// ---------- helper: call GraphQL persisted query ----------
async function fetchRecentGameList() {
  // Build URL with operationName + variables + extensions (persisted)
  const vars = encodeURIComponent(JSON.stringify(DEFAULT_VARS));
  const ext = encodeURIComponent(JSON.stringify({ persistedQuery: { version: 1, sha256Hash: PERSISTED_SHA }}));
  const url = `${GRAPHQL_BASE}?operationName=GameList&variables=${vars}&extensions=${ext}`;

  // According to your earlier curl, they POST with a minimal body as well
  const body = JSON.stringify({ query: "query { __typename }" });

  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body
    });
    if (!r.ok) {
      const t = await r.text();
      throw new Error(`HTTP ${r.status}: ${t}`);
    }
    const json = await r.json();
    return json;
  } catch (err) {
    console.error("GraphQL request failed:", err.message || err);
    return null;
  }
}

// ---------- heuristic parser ----------
/*
  The GraphQL response shape may vary. We'll attempt to find an array of recent rolls in several common places,
  then extract a reasonable unique id and color for each roll.
*/
function extractRollsFromGraphQL(json) {
  if (!json) return [];

  // search the object for arrays of objects that look like rolls
  // heuristics: item has fields like id, result/resultColor/outcome, createdAt, seed, etc.
  const candidates = [];

  function walk(o) {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) {
      // check if elements appear to be roll-like
      if (o.length > 0 && typeof o[0] === 'object') {
        const keys = Object.keys(o[0]);
        const keyStr = keys.join("|").toLowerCase();
        if (keyStr.includes("id") && (keyStr.includes("result") || keyStr.includes("color") || keyStr.includes("outcome") || keyStr.includes("roll"))) {
          candidates.push(o);
        }
      }
      o.forEach(walk);
    } else {
      Object.values(o).forEach(walk);
    }
  }
  walk(json.data || json);

  // pick the best candidate (largest length)
  let arr = [];
  if (candidates.length) {
    candidates.sort((a,b)=>b.length-a.length);
    arr = candidates[0];
  }

  // convert into normalized rolls: { id, color, timestamp, raw }
  const normalized = [];

  for (const item of arr) {
    // find id-like
    const id = item.id || item.rollId || item.rollID || item.uuid || item._id || item["rollId"] || null;

    // find color/outcome/result
    let color = null;
    const keys = Object.keys(item);
    for (const k of keys) {
      const v = ("" + item[k]).toLowerCase();
      if (v.includes("green") || v.includes("red") || v.includes("black")) {
        if (v.includes("green")) color = "green";
        else if (v.includes("red")) color = "red";
        else if (v.includes("black")) color = "black";
      }
    }

    // some APIs use numeric result (0/1/2 etc)
    if (!color) {
      if (typeof item.result === "string") {
        const v = item.result.toLowerCase();
        if (v.includes("green")) color = "green";
        if (v.includes("red")) color = "red";
        if (v.includes("black")) color = "black";
      } else if (typeof item.result === "number") {
        // heuristics: many roulette implementations: 0 green, others red/black unknown -> skip
        if (item.result === 0) color = "green";
      } else {
        // check nested fields
        for (const k of keys) {
          const val = item[k];
          if (val && typeof val === "object") {
            const s = JSON.stringify(val).toLowerCase();
            if (s.includes("green")) { color = "green"; break; }
            if (s.includes("red")) { color = "red"; break; }
            if (s.includes("black")) { color = "black"; break; }
          }
        }
      }
    }

    const timestamp = item.createdAt || item.time || item.timestamp || item.date || null;

    normalized.push({
      id: id || (timestamp ? `${timestamp}` : JSON.stringify(item).slice(0,60)),
      color,
      timestamp,
      raw: item
    });
  }

  return normalized;
}

// ---------- main poll loop ----------
async function pollLoop() {
  console.log("Starting polling loop. POLL_MS=", POLL_MS, "NOTIFY_AT=", NOTIFY_AT.join(","));
  // initial test message
  await sendTelegram("🤖 CSGORoll watcher started (Railway/VPS mode).");

  setInterval(async () => {
    const res = await fetchRecentGameList();
    if (!res) return;

    const rolls = extractRollsFromGraphQL(res);
    if (!rolls || !rolls.length) {
      // if we can't parse any rolls, log the body for debugging once
      console.warn("No roll array detected in GraphQL response. Raw response saved to console.");
      console.log(JSON.stringify(res).slice(0, 3000));
      return;
    }

    // assume rolls are ordered newest-first (ID_DESC)
    // process from oldest to newest so streak updates naturally
    const ordered = rolls.slice().reverse();

    for (const r of ordered) {
      if (!r.color) {
        // unknown color — skip but log once
        console.debug("Unknown color for roll id", r.id, "raw:", r.raw);
        continue;
      }

      // if we've already processed this roll id, skip
      if (lastRollId && r.id === lastRollId) {
        // we've reached already processed area; skip remaining newer ones
        continue;
      }

      // process this roll
      // NOTE: because ordered is oldest->newest, we update lastRollId after each processed roll
      console.log("Processing roll:", r.id, r.color, r.timestamp);

      if (r.color === "green") {
        greenStreak = 0;
        await sendTelegram(`🟢 PALA JE ZELENA — streak resetovan! (roll ${r.id})`);
      } else {
        greenStreak++;
        // notify only on configured thresholds
        if (NOTIFY_AT.includes(greenStreak)) {
          await sendTelegram(`⚠️ Streak: <b>${greenStreak}</b> rundi bez zelene (latest roll ${r.id}, color ${r.color})`);
        }
      }

      // set lastRollId to the id of this processed roll
      lastRollId = r.id;
    }

  }, POLL_MS);
}

// ---------- start ----------
pollLoop().catch(err => {
  console.error("Fatal error in pollLoop:", err);
  process.exit(1);
});
