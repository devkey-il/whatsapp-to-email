// wa-link — "מכשיר מקושר" לוואטסאפ (כמו וואטסאפ ווב), רץ בשרת קטן בגוגל קלאוד.
// מקבל הודעות ומעביר אותן ל-Worker ב-Cloudflare (תיקיית cloudflare-worker), שמכניס אותן לג'ימייל.
// קבצים (תמונות, סרטונים, קוליות) עולים מכאן ישירות לדרייב. שולח הודעות שה-Worker מבקש (תשובות מהמייל).
// ההגדרות — בקובץ .env (ראו .env.example).
import makeWASocket, { useMultiFileAuthState, DisconnectReason, Browsers, downloadMediaMessage, isJidGroup, jidNormalizedUser } from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { driveFolder, uploadFile, purgeOld, gapi } from "./google.mjs";
import { spawn } from "node:child_process";

const { PHONE, BRIDGE_URL, LINK_KEY, PORT = "8080" } = process.env;
const AUTH_DIR = process.env.AUTH_DIR || "./auth";
// קבצים עולים ישירות לדרייב (תעבורה לגוגל — לא מחויבת). לגשר ב-Cloudflare עובר רק טקסט.
const MAX_MEDIA = 2000 * 1024 * 1024; // המגבלה של וואטסאפ עצמו
const WA_FOLDER = process.env.DRIVE_FOLDER || "וואטסאפ - קבצים";
// תקרת תעבורה חודשית ליעדים שאינם של גוגל (טקסט לגשר) — הרבה מתחת ל-1GB החינמי
const MONTH_CAP = 500 * 1024 * 1024;
const STATE_DIR = process.env.STATE_DIR || ".";
const USAGE_FILE = STATE_DIR + "/usage.json";
function usage() {
  const month = new Date().toISOString().slice(0, 7);
  try { const u = JSON.parse(fs.readFileSync(USAGE_FILE, "utf8")); if (u.month === month) return u; } catch {}
  return { month, bytes: 0 };
}
function addUsage(n) { const u = usage(); u.bytes += n; try { fs.writeFileSync(USAGE_FILE, JSON.stringify(u)); } catch {} }
const logger = pino({ level: "warn" });

let sock = null;
let wantPair = false; // ברקוד נשלח רק כשמבקשים (כדי שלא יפוג לפני שהוא מוכן)
let state = { connected: false, lastPairCode: null, lastPairAt: 0, me: null, startedAt: Date.now(), received: 0, sent: 0, lastError: null };
const groupNames = new Map();

async function notifyBridge(kind, text, image) {
  try {
    await fetch(`${BRIDGE_URL}/link-notify`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-link-key": LINK_KEY },
      body: JSON.stringify({ kind, text, image }),
    });
  } catch (e) {
    logger.error(e);
  }
}

// מזהה וואטסאפ ← קוד שמתאים לכתובת מייל (בלי @)
function codeFor(jid) {
  const [user, server] = jid.split("@");
  const u = user.split(":")[0].replace(/-/g, "x");
  if (server === "g.us") return "g" + u;
  if (server === "lid") return "l" + u;
  return u; // s.whatsapp.net
}
function jidFor(code) {
  if (code.startsWith("g")) return code.slice(1).replace(/x/g, "-") + "@g.us";
  if (code.startsWith("l")) return code.slice(1) + "@lid";
  return code + "@s.whatsapp.net";
}

function unwrap(msg) {
  let m = msg || {};
  for (let i = 0; i < 4; i++) {
    const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message || m.documentWithCaptionMessage?.message || m.editedMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

async function groupName(jid) {
  if (groupNames.has(jid)) return groupNames.get(jid);
  try {
    const md = await sock.groupMetadata(jid);
    groupNames.set(jid, md.subject);
    return md.subject;
  } catch {
    return "קבוצה";
  }
}

async function forward(m) {
  if (forwarded.has(m.key?.id)) return; // הודעה שכבר הועברה למייל (וואטסאפ שולח לפעמים שוב אחרי התחברות מחדש)
  forwarded.add(m.key?.id);
  if (forwarded.size > 5000) forwarded.clear();
  const key = m.key;
  const fromMe = !!key.fromMe;
  let chat = key.remoteJid;
  if (!chat || chat === "status@broadcast" || chat.endsWith("@newsletter") || chat.endsWith("@broadcast")) return;
  // עדיפות למספר טלפון אמיתי כשההודעה מגיעה עם מזהה פרטי (LID)
  if (chat.endsWith("@lid") && key.remoteJidAlt) chat = key.remoteJidAlt;
  const group = isJidGroup(chat);
  let sender = group ? key.participantAlt || key.participant || "" : chat;
  sender = sender ? jidNormalizedUser(sender) : "";
  const raw = m.message || {};
  const c = unwrap(raw);
  const type = Object.keys(c).find((k) => k !== "messageContextInfo" && k !== "senderKeyDistributionMessage") || "unknown";
  // תמונה/סרטון לצפייה חד-פעמית: וואטסאפ לא מעביר אותם למכשירים מקושרים — רק הודעה שמשהו מחכה בטלפון
  const viewOnce = Object.keys(raw).some((k) => /^viewOnce/.test(k)) || !!c[type]?.viewOnce;

  const meta = {
    id: key.id,
    chat: codeFor(chat),
    group,
    groupName: group ? await groupName(chat) : "",
    sender: sender ? codeFor(sender) : "",
    senderPhone: sender && sender.endsWith("@s.whatsapp.net") ? sender.split("@")[0] : "",
    pushName: m.pushName || "",
    timestamp: Number(m.messageTimestamp || Date.now() / 1000),
    type,
    text: "",
    quoted: !!c[type]?.contextInfo?.quotedMessage,
    fromMe,
  };
  if (fromMe) { receipts.set(key.id, { mail: null, level: 0, at: Date.now() }); reportStatus(key.id, 1); }
  let file = null;
  if (viewOnce && !fromMe) {
    const what = /video/i.test(type) ? "סרטון" : /audio/i.test(type) ? "הודעה קולית" : "תמונה";
    meta.type = "text";
    meta.text = `📸 נשלח${what === "תמונה" ? "ה" : what === "הודעה קולית" ? "ה" : ""} אליך ${what} לצפייה חד-פעמית — אפשר לפתוח רק בטלפון.`;
  }
  if (!(viewOnce && !fromMe)) switch (type) {
    case "conversation": meta.text = c.conversation; meta.type = "text"; break;
    case "extendedTextMessage": meta.text = c.extendedTextMessage.text; meta.type = "text"; break;
    case "reactionMessage": meta.type = "reaction"; meta.text = c.reactionMessage.text || ""; break;
    case "locationMessage": case "liveLocationMessage": {
      const l = c[type];
      meta.type = "location";
      meta.text = `${l.name || ""} ${l.address || ""}\nhttps://maps.google.com/?q=${l.degreesLatitude},${l.degreesLongitude}`.trim();
      break;
    }
    case "contactMessage": meta.type = "contacts"; meta.text = c.contactMessage.displayName + "\n" + (c.contactMessage.vcard || "").match(/TEL[^:]*:([^\n]+)/g)?.map((t) => t.split(":")[1]).join(", "); break;
    case "contactsArrayMessage": meta.type = "contacts"; meta.text = (c.contactsArrayMessage.contacts || []).map((x) => x.displayName).join(", "); break;
    // הודעות עסקיות (תפריטים, כפתורים) — מציגים את הטקסט ואת האפשרויות
    case "listMessage": {
      const l = c.listMessage;
      const rows = (l.sections || []).flatMap((sec) => [sec.title ? `\n${sec.title}:` : "", ...(sec.rows || []).map((r) => `• ${r.title}${r.description ? " — " + r.description : ""}`)]).filter(Boolean);
      meta.type = "text"; meta.text = [l.title, l.description, l.footerText, rows.length ? `\n[${l.buttonText || "אפשרויות"}]` : "", ...rows].filter(Boolean).join("\n"); break;
    }
    case "buttonsMessage": {
      const b = c.buttonsMessage;
      meta.type = "text"; meta.text = [b.contentText || b.text, b.footerText, ...(b.buttons || []).map((x) => "• " + (x.buttonText?.displayText || ""))].filter(Boolean).join("\n"); break;
    }
    case "templateMessage": {
      const t = c.templateMessage.hydratedTemplate || c.templateMessage.hydratedFourRowTemplate || {};
      meta.type = "text"; meta.text = [t.hydratedTitleText, t.hydratedContentText, t.hydratedFooterText, ...(t.hydratedButtons || []).map((x) => "• " + (x.quickReplyButton?.displayText || x.urlButton?.displayText + " " + (x.urlButton?.url || "") || x.callButton?.displayText || ""))].filter(Boolean).join("\n"); break;
    }
    case "interactiveMessage": {
      const im = c.interactiveMessage;
      const btns = (im.nativeFlowMessage?.buttons || []).map((x) => { try { const p = JSON.parse(x.buttonParamsJson || "{}"); return "• " + (p.display_text || p.title || x.name) + (p.url ? " " + p.url : ""); } catch { return ""; } });
      meta.type = "text"; meta.text = [im.header?.title, im.body?.text, im.footer?.text, ...btns].filter(Boolean).join("\n"); break;
    }
    case "buttonsResponseMessage": meta.type = "text"; meta.text = c.buttonsResponseMessage.selectedDisplayText || ""; break;
    case "listResponseMessage": meta.type = "text"; meta.text = c.listResponseMessage.title || ""; break;
    case "templateButtonReplyMessage": meta.type = "text"; meta.text = c.templateButtonReplyMessage.selectedDisplayText || ""; break;
    case "pollCreationMessage": case "pollCreationMessageV3": meta.type = "poll"; meta.text = c[type].name + "\n" + (c[type].options || []).map((o) => "• " + o.optionName).join("\n"); break;
    case "imageMessage": case "videoMessage": case "audioMessage": case "documentMessage": case "stickerMessage": {
      const media = c[type];
      meta.type = { imageMessage: "image", videoMessage: "video", audioMessage: media.ptt ? "voice" : "audio", documentMessage: "document", stickerMessage: "sticker" }[type];
      meta.text = media.caption || "";
      meta.filename = media.fileName || "";
      meta.mime = media.mimetype || "application/octet-stream";
      const size = Number(media.fileLength || 0);
      if (size && size > MAX_MEDIA) { meta.tooBig = Math.round(size / 1e6); break; }
      const tmp = path.join(os.tmpdir(), "wa-" + key.id.replace(/\W/g, ""));
      try {
        // הורדה עם עד 3 ניסיונות — תקלות רשת רגעיות ("fetch failed") לא יפילו הודעה קולית או תמונה
        for (let a = 0; ; a++) {
          try {
            const stream = await downloadMediaMessage(m, "stream", {}, { logger, reuploadRequest: sock.updateMediaMessage });
            await pipeline(stream, fs.createWriteStream(tmp));
            break;
          } catch (err) {
            if (a >= 2) throw err;
            await new Promise((r) => setTimeout(r, 4000 * (a + 1)));
          }
        }
        const ext = (meta.mime.split("/")[1] || "bin").split(";")[0].replace("jpeg", "jpg");
        const who = (group ? meta.groupName : meta.pushName || meta.senderPhone || "וואטסאפ").replace(/[\\/:*?"<>|]/g, "");
        const name = meta.filename || `${who} ${new Date(meta.timestamp * 1000).toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem" }).replace(/\//g, ".")} ${meta.type}-${key.id.slice(-6)}.${ext}`;
        meta.drive = await uploadFile(tmp, name, meta.mime, await driveFolder(WA_FOLDER));
      } catch (e) {
        meta.mediaError = String(e.message || e).slice(0, 100);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      break;
    }
    case "protocolMessage": case "messageContextInfo": // מחיקות/עדכונים פנימיים
    case "albumMessage": case "associatedChildMessage": // אלבום — התמונות עצמן מגיעות כל אחת בנפרד
    case "secretEncryptedMessage": case "encReactionMessage": case "encCommentMessage": case "keepInChatMessage": case "pinInChatMessage": return; // עדכונים מוצפנים פנימיים (עריכה/תגובה) — לא הודעה לקריאה
    default: meta.text = `(סוג הודעה: ${type})`;
  }

  // הודעה בלי שום תוכן (לא טקסט ולא קובץ) — לא שולחים מייל ריק
  if (!meta.text && meta.type === "text" && !meta.viewOnce) return;
  if (usage().bytes > MONTH_CAP) { state.lastError = "תקרת תעבורה חודשית ליעדים חיצוניים"; return; }
  addUsage(4096 + Buffer.byteLength(JSON.stringify(meta)));
  const form = new FormData();
  form.append("meta", JSON.stringify(meta));

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`${BRIDGE_URL}/ingest`, { method: "POST", headers: { "x-link-key": LINK_KEY }, body: form });
      if (r.ok) { state.received++; return; }
      state.lastError = `ingest ${r.status}: ${(await r.text()).slice(0, 200)}`;
    } catch (e) {
      state.lastError = String(e);
    }
    await new Promise((res) => setTimeout(res, 3000 * (attempt + 1)));
  }
}

async function start() {
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  sock = makeWASocket({ auth, logger, browser: Browsers.macOS("Chrome"), markOnlineOnConnect: false, syncFullHistory: false });
  sock.ev.on("creds.update", saveCreds);

  // קישור בסריקת QR: התמונה נשלחת למייל באירוע ה-QR הראשון (כשהחיבור לוואטסאפ מוכן)
  let pendingPair = !auth.creds.me && wantPair;
  wantPair = false;

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr && pendingPair) {
      pendingPair = false;
      try {
        const png = await QRCode.toBuffer(qr, { width: 480, margin: 2 });
        state.lastPairAt = Date.now();
        await notifyBridge("qr", "", png.toString("base64"));
      } catch (e) {
        state.lastError = "qr: " + e.message;
      }
    }
    if (connection === "open") {
      state.connected = true;
      state.me = sock.user?.id || null;
      state.lastPairCode = null;
      // הודעת "מחובר" רק אחרי קישור חדש — לא בכל התחברות מחדש שגרתית
      if (state.lastPairAt) await notifyBridge("connected", state.me || "");
      state.lastPairAt = 0;
    }
    if (connection === "close") {
      state.connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        if (state.me || sock?.authState?.creds?.registered)
          await notifyBridge("logged_out", "וואטסאפ ניתק את הגשר (התנתקות או שלא נפתח הטלפון זמן רב). צריך לקשר מחדש.");
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      }
      // ברקוד שלא נסרק בזמן — הודעה אחת, ואפשר לבקש חדש
      if (state.lastPairAt && !sock?.authState?.creds?.me && code !== DisconnectReason.restartRequired) {
        state.lastPairAt = 0;
        await notifyBridge("expired", "הברקוד פג לפני שנסרק. אפשר לבקש ברקוד חדש.");
      }
      setTimeout(start, code === DisconnectReason.loggedOut ? 5_000 : 3_000);
    }
  });

  // שיחות קול/וידאו: הטלפון מצלצל כרגיל. אם השיחה לא נענתה — תשובה אוטומטית למתקשר (CALL_AUTO_REPLY), ונרשם במייל.
  sock.ev.on("call", async (calls) => {
    for (const c of calls) {
      const rec = callLog.get(c.id) || { from: c.from, isVideo: !!c.isVideo, isGroup: !!c.isGroup, answered: false, done: false, at: Date.now() };
      callLog.set(c.id, rec);
      if (c.status === "accept") rec.answered = true;
      if (!["timeout", "terminate", "reject"].includes(c.status) || rec.done) continue;
      rec.done = true;
      try { await handleCallEnd(c.id, rec); } catch (e) { state.lastError = "call: " + String(e.message || e).slice(0, 100); }
    }
    for (const [k, v] of callLog) if (Date.now() - v.at > 3600_000) callLog.delete(k);
  });

  // סטטוס הודעות שיצאו: 3 = נמסר, 4/5 = נקרא/הושמע
  sock.ev.on("messages.update", (updates) => {
    for (const u of updates) {
      if (!u.key?.fromMe || !receipts.has(u.key.id)) continue;
      const st = u.update?.status;
      if (st === 3) reportStatus(u.key.id, 2);
      else if (st >= 4) reportStatus(u.key.id, 3);
    }
  });
  sock.ev.on("message-receipt.update", (updates) => {
    for (const u of updates) {
      if (!receipts.has(u.key?.id)) continue;
      if (u.receipt?.readTimestamp) reportStatus(u.key.id, 3);
      else if (u.receipt?.receiptTimestamp) reportStatus(u.key.id, 2);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    for (const m of messages) {
      // הודעות שלך שנשלחו מהטלפון עצמו (לא מהגשר) — גם הן עוברות למייל, כדי לראות את כל השיחה
      if (m.key?.fromMe) {
        const ts = Number(m.messageTimestamp || 0) * 1000;
        if (!ts || Date.now() - ts > 10 * 60_000) continue; // לא היסטוריה ישנה
        setTimeout(() => { if (!bridgeSent.has(m.key.id)) forward(m).catch((e) => { state.lastError = String(e?.stack || e).slice(0, 300); }); }, 4000);
        continue;
      }
      if (type !== "notify") continue;
      try { await forward(m); } catch (e) { state.lastError = String(e?.stack || e).slice(0, 300); }
    }
  });
}

const callLog = new Map();
const CALL_REPLY = (process.env.CALL_AUTO_REPLY || "").replace(/\\n/g, "\n"); // ריק = בלי תשובה אוטומטית
async function handleCallEnd(id, rec) {
  let chat = rec.from;
  const kind = rec.isVideo ? "שיחת וידאו" : "שיחה קולית";
  let replied = false;
  if (!rec.answered && !rec.isGroup && CALL_REPLY) {
    try { await sock.sendMessage(chat, { text: CALL_REPLY }); replied = true; } catch {}
  }
  const meta = {
    id: "call." + id,
    chat: codeFor(chat.endsWith("@lid") ? chat : jidNormalizedUser(chat)),
    group: false,
    groupName: "",
    sender: "",
    senderPhone: chat.endsWith("@s.whatsapp.net") ? chat.split("@")[0] : "",
    pushName: "",
    timestamp: Math.floor(Date.now() / 1000),
    type: "call",
    text: rec.answered
      ? `${rec.isVideo ? "🎥" : "📞"} ${kind} — נענתה בטלפון`
      : `${rec.isVideo ? "🎥" : "📞"} ${kind} שלא נענתה` + (replied ? `\n\n↩️ נשלחה למתקשר תשובה אוטומטית:\n${CALL_REPLY}` : ""),
  };
  const form = new FormData();
  form.append("meta", JSON.stringify(meta));
  await fetch(`${BRIDGE_URL}/ingest`, { method: "POST", headers: { "x-link-key": LINK_KEY }, body: form });
}


const ffmpeg = (args) => new Promise((res, rej) => {
  const p = spawn("ffmpeg", ["-y", "-loglevel", "error", ...args]);
  p.on("close", (c) => (c === 0 ? res() : rej(new Error("ffmpeg " + c))));
  p.on("error", rej);
});
// ---- איסוף הודעות יוצאות מה-Worker (תשובות מהמייל) כל 10 שניות ----
// מזהי הודעות שכבר נשלחו — נשמרים בקובץ, כך שגם אחרי הפעלה מחדש של השרת לא נשלח שוב
const SENT_FILE = STATE_DIR + "/sent-ids.json";
// קובץ ששלחת במייל (תמונה, סרטון, מסמך) → הודעת וואטסאפ. תמונה שאינה JPEG מומרת ל-JPEG, כדי שתוצג בכל טלפון
async function mediaContent(item) {
  const { msg, att, mime, name } = item.media;
  const j = await gapi(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg}/attachments/${att}`);
  let buf = Buffer.from(String(j.data || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
  addUsage(buf.length);
  const caption = item.caption || undefined;
  if (/^image\//.test(mime) && !/gif/.test(mime)) {
    if (!/jpe?g/.test(mime)) {
      const tmp = `/tmp/img-${Date.now()}`;
      fs.writeFileSync(tmp, buf);
      try {
        await ffmpeg(["-i", tmp, "-q:v", "3", tmp + ".jpg"]);
        buf = fs.readFileSync(tmp + ".jpg");
      } finally { fs.rmSync(tmp, { force: true }); fs.rmSync(tmp + ".jpg", { force: true }); }
    }
    return { image: buf, mimetype: "image/jpeg", caption };
  }
  if (/^video\//.test(mime)) return { video: buf, mimetype: mime, caption };
  if (/^audio\//.test(mime)) return { audio: buf, mimetype: mime };
  return { document: buf, mimetype: mime, fileName: name || "file", caption };
}
const sentOut = new Set((() => { try { return JSON.parse(fs.readFileSync(SENT_FILE, "utf8")); } catch { return []; } })());
const saveSent = () => { try { fs.writeFileSync(SENT_FILE, JSON.stringify([...sentOut].slice(-2000))); } catch {} };
// אישורי שליחה/מסירה/קריאה של הודעות שנשלחו מהמייל → תווית על המייל ששלחת
const receipts = new Map();
const bridgeSent = new Set(); // הודעות שהגשר עצמו שלח (כדי לא להעביר אותן שוב למייל כ"נשלח מהטלפון")
const LEVELS = { 1: "sent", 2: "delivered", 3: "read" };
function reportStatus(waId, level) {
  const r = receipts.get(waId);
  if (!r || level <= r.level) return; // לא יורדים בסטטוס (למשל "נמסר" אחרי "נקרא")
  r.level = level;
  fetch(`${BRIDGE_URL}/link-status`, { method: "POST", headers: { "x-link-key": LINK_KEY, "content-type": "application/json" }, body: JSON.stringify({ id: r.mail || undefined, wa: waId, status: LEVELS[level] }) }).catch(() => {});
  if (level === 3) receipts.delete(waId);
  for (const [k, v] of receipts) if (Date.now() - v.at > 7 * 86400_000) receipts.delete(k);
}
const forwarded = new Set();
async function pollOutbox() {
  if (!state.connected) return;
  try {
    const r = await fetch(`${BRIDGE_URL}/link-outbox`, { headers: { "x-link-key": LINK_KEY } });
    if (!r.ok) return;
    const box = await r.json();
    if (!box.length) return;
    const done = [], failed = [];
    for (const item of box) {
      if (item.notBefore && Date.now() < item.notBefore) continue; // מתוזמן לשליחה מאוחרת יותר
      // אותה הודעה לא נשלחת פעמיים (גם אם הגשר הכניס אותה לתור פעמיים)
      if (sentOut.has(item.id)) { done.push(item.id); continue; }
      sentOut.add(item.id);
      saveSent();
      try {
        let content = { text: item.text };
        if (item.media) content = await mediaContent(item);
        if (!content.text && !item.media) { done.push(item.id); continue; }
        const sent = await sock.sendMessage(jidFor(item.chat), content);
        done.push(item.id);
        if (sent?.key?.id) {
          bridgeSent.add(sent.key.id);
          if (bridgeSent.size > 2000) bridgeSent.clear();
          receipts.set(sent.key.id, { mail: /^[0-9a-f]{8,24}$/.test(item.id) ? item.id : null, level: 0, at: Date.now() });
          reportStatus(sent.key.id, 1);
        }
        state.sent++;
      } catch (e) {
        failed.push({ id: item.id, error: String(e.message || e).slice(0, 150) });
      }
    }
    if (!done.length && !failed.length) return;
    await fetch(`${BRIDGE_URL}/link-outbox`, { method: "POST", headers: { "x-link-key": LINK_KEY, "content-type": "application/json" }, body: JSON.stringify({ done, failed }) });
  } catch (e) {
    state.lastError = "outbox: " + e.message;
  }
}
setInterval(pollOutbox, 10_000);

// בקשה לברקוד חדש (לוחצים על הקישור במייל מה-Worker)
async function pollPair() {
  if (state.connected) return;
  try {
    const r = await fetch(`${BRIDGE_URL}/link-pair`, { headers: { "x-link-key": LINK_KEY } });
    if (!r.ok) return;
    const { want } = await r.json();
    if (!want) return;
    wantPair = true;
    try { sock?.end(new Error("restart for pairing")); } catch {}
    if (!sock) start();
  } catch {}
}
setInterval(pollPair, 3_000); // בדיקה מהירה, כדי שהקוד יגיע תוך שניות

// ---- HTTP: סטטוס (רק מהשרת עצמו) ----
http
  .createServer(async (req, res) => {
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); };
    if (req.headers["x-link-key"] !== LINK_KEY) return send(404, { error: "not found" });
    if (req.method === "GET" && req.url === "/status") return send(200, { ...state, groups: groupNames.size, usage: usage() });
    if (req.method === "POST" && req.url === "/pair") {
      if (state.connected) return send(200, { connected: true });
      try {
        const code = await sock.requestPairingCode(PHONE);
        state.lastPairCode = code; state.lastPairAt = Date.now();
        return send(200, { code });
      } catch (e) { return send(500, { error: e.message }); }
    }
    if (req.method === "POST" && req.url === "/send") {
      let body = "";
      for await (const chunk of req) body += chunk;
      try {
        const { chat, text } = JSON.parse(body);
        if (!state.connected) return send(503, { error: "לא מחובר לוואטסאפ" });
        await sock.sendMessage(jidFor(chat), { text });
        state.sent++;
        return send(200, { ok: true });
      } catch (e) { return send(500, { error: String(e.message || e) }); }
    }
    send(404, { error: "not found" });
  })
  .listen(Number(PORT), "127.0.0.1", () => console.log("wa-link listening on 127.0.0.1:" + PORT));

if (!PHONE || !BRIDGE_URL || !LINK_KEY) { console.error("missing PHONE / BRIDGE_URL / LINK_KEY"); process.exit(1); }
start();
// תשובות מהמייל → וואטסאפ תוך שניות: בודקים כל 15 שניות אם נשלח מייל לכתובת +wa,
// ומבקשים מה-Worker לטפל בו מיד (הגשר בודק גם בעצמו כל 5 דקות, כגיבוי)
const seenSent = new Set();
let sentPrimed = false;
async function pollSent() {
  if (!state.connected) return;
  try {
    const { messages = [] } = await gapi("https://gmail.googleapis.com/gmail/v1/users/me/messages?q=" + encodeURIComponent("in:sent newer_than:1h") + "&maxResults=10");
    for (const { id } of messages) {
      if (seenSent.has(id)) continue;
      seenSent.add(id);
      if (!sentPrimed) continue; // בהפעלה: רק מסמנים מה כבר קיים (הגשר מטפל בישנים)
      const m = await gapi(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=To`);
      const to = (m.payload?.headers || []).find((h) => h.name.toLowerCase() === "to")?.value || "";
      if (!/\+wa[gl]?[\dx]{6,40}@/.test(to)) continue;
      await fetch(`${BRIDGE_URL}/link-reply`, { method: "POST", headers: { "x-link-key": LINK_KEY, "content-type": "application/json" }, body: JSON.stringify({ id }) });
      setTimeout(pollOutbox, 1500); // לאסוף מיד את ההודעה לשליחה
    }
    sentPrimed = true;
    if (seenSent.size > 500) seenSent.clear(), (sentPrimed = false);
  } catch (e) {
    state.lastError = "sent: " + String(e.message || e).slice(0, 100);
  }
}
setInterval(pollSent, 15_000);
// קבצי וואטסאפ בדרייב נמחקים אחרי DRIVE_KEEP_DAYS ימים (בדיקה פעם ביום)
const purgeWa = () => driveFolder(WA_FOLDER).then((f) => purgeOld(f, Number(process.env.DRIVE_KEEP_DAYS || 15))).catch((e) => { state.lastError = "wa purge: " + e.message; });
setTimeout(purgeWa, 5 * 60_000);
setInterval(purgeWa, 24 * 3600_000);
