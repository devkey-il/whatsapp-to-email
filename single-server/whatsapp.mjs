// החיבור לוואטסאפ כ"מכשיר מקושר" (כמו וואטסאפ ווב), עם הספרייה Baileys.
// מקבל הודעות ומעביר אותן ל-mail.mjs, ושולח הודעות שנכתבו במייל.
import makeWASocket, { useMultiFileAuthState, DisconnectReason, Browsers, downloadMediaMessage, isJidGroup, jidNormalizedUser } from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";
import { AUTH_DIR, store, save, addUsage, usageLeft } from "./store.mjs";
import { deliver, notice, onReceipt } from "./mail.mjs";

const FILTERED = process.env.FILTERED_MODE === "1";
const PHONE = (process.env.PHONE || "").replace(/\D/g, "");
const PAIR_METHOD = process.env.PAIR_METHOD === "code" ? "code" : "qr";
const ALERT_AFTER_MIN = Number(process.env.ALERT_AFTER_MINUTES || 10);
const CALL_REPLY = (process.env.CALL_AUTO_REPLY || "").replace(/\\n/g, "\n");
const MAX_MEDIA = 2000 * 1024 * 1024;
const logger = pino({ level: "warn" });

export const status = { connected: false, me: null, since: Date.now(), received: 0, sent: 0, lastError: null, pairing: null };
let sock = null;
let pairMode = null; // "qr" / "code" — קישור שמתבצע עכשיו
let paused = false; // לא מנסים להתחבר עד שתגיע פקודה במייל (אחרי ניתוק יזום, או ברקוד שפג במצב סינון)
let manualLogout = false;
let downSince = 0;
let alerted = false;
const groupNames = new Map();
const forwarded = new Set();
const bridgeSent = new Set();
const callLog = new Map();
let gen = 0; // כל חיבור חדש מקבל מספר; אירועים מחיבור ישן מתעלמים מהם
function restart() {
  const old = sock;
  gen++;
  try { old?.end(undefined); } catch {}
  setTimeout(start, 500);
}

// ---------- מזהים: jid של וואטסאפ ↔ קוד שמתאים לכתובת מייל ----------
export function codeFor(jid) {
  const [user, server] = jid.split("@");
  const u = user.split(":")[0].replace(/-/g, "x");
  if (server === "g.us") return "g" + u;
  if (server === "lid") return "l" + u;
  return u;
}
export function jidFor(code) {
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

// ---------- הודעה נכנסת → מבנה פשוט (meta) + קובץ זמני אם יש מדיה ----------
async function parse(m) {
  const key = m.key;
  const fromMe = !!key.fromMe;
  let chat = key.remoteJid;
  if (!chat || chat === "status@broadcast" || chat.endsWith("@newsletter") || chat.endsWith("@broadcast")) return null;
  if (chat.endsWith("@lid") && key.remoteJidAlt) chat = key.remoteJidAlt; // עדיפות למספר טלפון אמיתי
  const group = isJidGroup(chat);
  let sender = group ? key.participantAlt || key.participant || "" : chat;
  sender = sender ? jidNormalizedUser(sender) : "";
  const raw = m.message || {};
  const c = unwrap(raw);
  const type = Object.keys(c).find((k) => k !== "messageContextInfo" && k !== "senderKeyDistributionMessage") || "unknown";
  const viewOnce = Object.keys(raw).some((k) => /^viewOnce/.test(k)) || !!c[type]?.viewOnce;
  const meta = {
    id: key.id,
    chat: codeFor(chat),
    group,
    groupName: group ? await groupName(chat) : "",
    senderPhone: sender.endsWith("@s.whatsapp.net") ? sender.split("@")[0] : "",
    pushName: m.pushName || "",
    timestamp: Number(m.messageTimestamp || Date.now() / 1000),
    type: "text",
    text: "",
    quoted: !!c[type]?.contextInfo?.quotedMessage,
    fromMe,
  };
  if (viewOnce && !fromMe) {
    // וואטסאפ לא מעביר "צפייה חד-פעמית" למכשירים מקושרים
    const what = /video/i.test(type) ? "סרטון" : /audio/i.test(type) ? "הודעה קולית" : "תמונה";
    meta.text = `📸 נשלח אליך פריט לצפייה חד-פעמית (${what}) — אפשר לפתוח אותו רק בטלפון.`;
    return { meta };
  }
  const list = (arr) => arr.filter(Boolean).join("\n");
  switch (type) {
    case "conversation": meta.text = c.conversation; break;
    case "extendedTextMessage": meta.text = c.extendedTextMessage.text; break;
    case "reactionMessage": meta.type = "reaction"; meta.text = c.reactionMessage.text || ""; break;
    case "locationMessage": case "liveLocationMessage": {
      const l = c[type];
      meta.type = "location";
      meta.text = `${l.name || ""} ${l.address || ""}\nhttps://maps.google.com/?q=${l.degreesLatitude},${l.degreesLongitude}`.trim();
      break;
    }
    case "contactMessage": meta.type = "contacts"; meta.text = c.contactMessage.displayName + "\n" + ((c.contactMessage.vcard || "").match(/TEL[^:]*:([^\n]+)/g)?.map((t) => t.split(":")[1]).join(", ") || ""); break;
    case "contactsArrayMessage": meta.type = "contacts"; meta.text = (c.contactsArrayMessage.contacts || []).map((x) => x.displayName).join(", "); break;
    // הודעות עסקיות (תפריטים, כפתורים) — הטקסט והאפשרויות
    case "listMessage": {
      const l = c.listMessage;
      const rows = (l.sections || []).flatMap((s) => [s.title ? `\n${s.title}:` : "", ...(s.rows || []).map((r) => `• ${r.title}${r.description ? " — " + r.description : ""}`)]);
      meta.text = list([l.title, l.description, l.footerText, rows.length ? `\n[${l.buttonText || "אפשרויות"}]` : "", ...rows]);
      break;
    }
    case "buttonsMessage": { const b = c.buttonsMessage; meta.text = list([b.contentText || b.text, b.footerText, ...(b.buttons || []).map((x) => "• " + (x.buttonText?.displayText || ""))]); break; }
    case "templateMessage": {
      const t = c.templateMessage.hydratedTemplate || c.templateMessage.hydratedFourRowTemplate || {};
      meta.text = list([t.hydratedTitleText, t.hydratedContentText, t.hydratedFooterText, ...(t.hydratedButtons || []).map((x) => "• " + (x.quickReplyButton?.displayText || (x.urlButton ? x.urlButton.displayText + " " + (x.urlButton.url || "") : "") || x.callButton?.displayText || ""))]);
      break;
    }
    case "interactiveMessage": {
      const im = c.interactiveMessage;
      const btns = (im.nativeFlowMessage?.buttons || []).map((x) => { try { const p = JSON.parse(x.buttonParamsJson || "{}"); return "• " + (p.display_text || p.title || x.name) + (p.url ? " " + p.url : ""); } catch { return ""; } });
      meta.text = list([im.header?.title, im.body?.text, im.footer?.text, ...btns]);
      break;
    }
    case "buttonsResponseMessage": meta.text = c.buttonsResponseMessage.selectedDisplayText || ""; break;
    case "listResponseMessage": meta.text = c.listResponseMessage.title || ""; break;
    case "templateButtonReplyMessage": meta.text = c.templateButtonReplyMessage.selectedDisplayText || ""; break;
    case "pollCreationMessage": case "pollCreationMessageV3": meta.type = "poll"; meta.text = c[type].name + "\n" + (c[type].options || []).map((o) => "• " + o.optionName).join("\n"); break;
    case "imageMessage": case "videoMessage": case "audioMessage": case "documentMessage": case "stickerMessage": {
      const media = c[type];
      meta.type = { imageMessage: "image", videoMessage: "video", audioMessage: media.ptt ? "voice" : "audio", documentMessage: "document", stickerMessage: "sticker" }[type];
      meta.text = media.caption || "";
      meta.mime = media.mimetype || "application/octet-stream";
      const size = Number(media.fileLength || 0);
      if (size > MAX_MEDIA) { meta.tooBig = Math.round(size / 1e6); return { meta }; }
      const tmp = path.join(os.tmpdir(), "wa-" + key.id.replace(/\W/g, ""));
      try {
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
        const who = (group ? meta.groupName : meta.pushName || meta.senderPhone || "whatsapp").replace(/[\\/:*?"<>|]/g, "");
        const day = new Date(meta.timestamp * 1000).toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem" }).replace(/\//g, ".");
        return { meta, file: { path: tmp, mime: meta.mime, name: media.fileName || `${who} ${day} ${meta.type}-${key.id.slice(-6)}.${ext}`, size: fs.statSync(tmp).size } };
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        meta.mediaError = String(e.message || e).slice(0, 100);
        return { meta };
      }
    }
    // עדכונים פנימיים (מחיקות, עריכות מוצפנות, אלבום — התמונות עצמן מגיעות בנפרד)
    case "protocolMessage": case "messageContextInfo": case "albumMessage": case "associatedChildMessage":
    case "secretEncryptedMessage": case "encReactionMessage": case "encCommentMessage": case "keepInChatMessage": case "pinInChatMessage":
      return null;
    default: meta.text = `(סוג הודעה: ${type})`;
  }
  if (!meta.text && meta.type === "text") return null; // הודעה ריקה — לא שולחים מייל ריק
  return { meta };
}

async function forward(m) {
  if (forwarded.has(m.key?.id)) return; // וואטסאפ שולח לפעמים שוב אחרי התחברות מחדש
  forwarded.add(m.key?.id);
  if (forwarded.size > 5000) forwarded.clear();
  const r = await parse(m);
  if (!r) return;
  if (r.meta.fromMe) store.receipts[r.meta.id] = { mail: null, level: 1, at: Date.now() };
  await deliver(r.meta, r.file);
  status.received++;
}

// ---------- חיבור ----------
const pairHelp = (mode) =>
  mode === "code"
    ? "בטלפון: וואטסאפ ← הגדרות ← מכשירים מקושרים ← קישור מכשיר ← \"קישור באמצעות מספר טלפון במקום\" ← להקליד את הקוד."
    : "בטלפון: וואטסאפ ← הגדרות ← מכשירים מקושרים ← קישור מכשיר ← לסרוק את הברקוד (פותחים את התמונה המצורפת על מסך המחשב).";

export async function start() {
  if (paused) return;
  const my = ++gen;
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const registered = !!auth.creds.registered || !!auth.creds.me;
  if (!registered && !pairMode) pairMode = PAIR_METHOD;
  if (pairMode === "code" && !PHONE) { pairMode = "qr"; console.log("PHONE לא מוגדר ב-.env — עוברים לקישור בברקוד"); }
  sock = makeWASocket({ auth, logger, browser: Browsers.macOS("Chrome"), markOnlineOnConnect: false, syncFullHistory: false });
  sock.ev.on("creds.update", saveCreds);
  let offered = false;

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (my !== gen) return;
    if (qr && !registered) {
      status.pairing = pairMode;
      try {
        if (pairMode === "qr") {
          console.log("\n" + (await QRCode.toString(qr, { type: "terminal", small: true })) + "\n" + pairHelp("qr") + "\n");
          if (FILTERED && !offered) {
            const png = await QRCode.toBuffer(qr, { width: 480, margin: 2 });
            await notice(`ברקוד לקישור הוואטסאפ — בתמונה המצורפת.\n\n${pairHelp("qr")}\nהברקוד תקף כדקה. אם פג — שלחו את הפקודה "ברקוד" לקבלת חדש, או "קוד" לקבלת קוד במקום ברקוד.`, [{ name: "whatsapp-qr.png", mime: "image/png", bytes: png }]);
          }
        } else if (!offered) {
          const code = await sock.requestPairingCode(PHONE);
          console.log(`\nקוד קישור: ${code}\n${pairHelp("code")}\n`);
          if (FILTERED) await notice(`קוד הקישור לוואטסאפ: ${code}\n\n${pairHelp("code")}\nהקוד תקף כמה דקות. אם פג — שלחו את הפקודה "קוד" לקבלת חדש, או "ברקוד" לקבלת ברקוד.`);
        }
      } catch (e) {
        status.lastError = "pairing: " + e.message;
      }
      offered = true;
    }
    if (connection === "open") {
      status.connected = true;
      status.me = sock.user?.id || null;
      status.since = Date.now();
      if (status.pairing) {
        console.log("מחובר לוואטסאפ: " + status.me);
        await notice(`✅ הגשר מחובר לוואטסאפ (${(status.me || "").split(/[:@]/)[0]}). מעכשיו ההודעות יגיעו למייל.`).catch(() => {});
      } else if (alerted) await notice("✅ החיבור לוואטסאפ חזר. ההודעות שוב מגיעות למייל.").catch(() => {});
      status.pairing = null;
      pairMode = null;
      downSince = 0;
      alerted = false;
    }
    if (connection === "close") {
      status.connected = false;
      downSince ||= Date.now();
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        if (manualLogout) {
          manualLogout = false;
          paused = true;
          await notice('הגשר נותק מוואטסאפ לפי בקשתך. לחיבור מחדש שלחו את הפקודה "ברקוד" או "קוד".').catch(() => {});
          return;
        }
        if (registered) await notice("⚠️ וואטסאפ ניתק את הגשר (התנתקות מהטלפון, או שהטלפון לא נפתח זמן רב). צריך לקשר מחדש." + (FILTERED ? " ברקוד חדש יישלח עכשיו." : " הברקוד מוצג במסוף של השרת.")).catch(() => {});
      } else if (!registered && code !== DisconnectReason.restartRequired && FILTERED) {
        // הברקוד/הקוד פג בלי שנסרק — לא שולחים עוד ועוד מיילים. מחכים לפקודה
        paused = true;
        status.pairing = null;
        pairMode = null;
        await notice('הברקוד/הקוד פג לפני שהקישור הושלם. לקבלת חדש שלחו את הפקודה "ברקוד" או "קוד".').catch(() => {});
        return;
      }
      setTimeout(() => { if (my === gen) start(); }, 3000);
    }
  });

  // שיחות: הטלפון מצלצל כרגיל. במייל נרשם שהייתה שיחה, ואם לא נענתה — תשובה אוטומטית (אם הוגדרה)
  sock.ev.on("call", async (calls) => {
    for (const c of calls) {
      const rec = callLog.get(c.id) || { from: c.from, isVideo: !!c.isVideo, isGroup: !!c.isGroup, answered: false, done: false, at: Date.now() };
      callLog.set(c.id, rec);
      if (c.status === "accept") rec.answered = true;
      if (!["timeout", "terminate", "reject"].includes(c.status) || rec.done) continue;
      rec.done = true;
      try { await callEnded(c.id, rec); } catch (e) { status.lastError = "call: " + String(e.message || e).slice(0, 100); }
    }
    for (const [k, v] of callLog) if (Date.now() - v.at > 3600_000) callLog.delete(k);
  });

  // אישורים על הודעות שיצאו: 2 = נמסר, 3 = נקרא
  sock.ev.on("messages.update", (updates) => {
    for (const u of updates) {
      if (!u.key?.fromMe) continue;
      const st = u.update?.status;
      if (st === 3) receipt(u.key.id, 2);
      else if (st >= 4) receipt(u.key.id, 3);
    }
  });
  sock.ev.on("message-receipt.update", (updates) => {
    for (const u of updates) {
      if (u.receipt?.readTimestamp) receipt(u.key?.id, 3);
      else if (u.receipt?.receiptTimestamp) receipt(u.key?.id, 2);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (my !== gen) return;
    for (const m of messages) {
      // הודעות שכתבת בטלפון עצמו — גם הן נכנסות למייל, כדי לראות את כל השיחה
      if (m.key?.fromMe) {
        const ts = Number(m.messageTimestamp || 0) * 1000;
        if (!ts || Date.now() - ts > 10 * 60_000) continue;
        setTimeout(() => { if (!bridgeSent.has(m.key.id)) forward(m).catch((e) => { status.lastError = String(e?.message || e).slice(0, 300); }); }, 4000);
        continue;
      }
      if (type !== "notify") continue;
      try { await forward(m); } catch (e) { status.lastError = String(e?.message || e).slice(0, 300); }
    }
  });
}

async function callEnded(id, rec) {
  const kind = rec.isVideo ? "שיחת וידאו" : "שיחה קולית";
  let replied = false;
  if (!rec.answered && !rec.isGroup && CALL_REPLY) {
    try { await sock.sendMessage(rec.from, { text: CALL_REPLY }); replied = true; } catch {}
  }
  const chat = rec.from.endsWith("@lid") ? rec.from : jidNormalizedUser(rec.from);
  await deliver({
    id: "call." + id,
    chat: codeFor(chat),
    group: false,
    groupName: "",
    senderPhone: chat.endsWith("@s.whatsapp.net") ? chat.split("@")[0] : "",
    pushName: "",
    timestamp: Math.floor(Date.now() / 1000),
    type: "call",
    text: rec.answered
      ? `${rec.isVideo ? "🎥" : "📞"} ${kind} — נענתה בטלפון`
      : `${rec.isVideo ? "🎥" : "📞"} ${kind} שלא נענתה` + (replied ? `\n\n↩️ נשלחה תשובה אוטומטית:\n${CALL_REPLY}` : ""),
  });
}

function receipt(waId, level) {
  const r = store.receipts[waId];
  if (!r || level <= r.level) return; // לא יורדים בסטטוס (למשל "נמסר" אחרי "נקרא")
  r.level = level;
  save();
  if (r.mail) onReceipt(r.mail, level).catch((e) => { status.lastError = "receipt: " + e.message; });
}

// ---------- שליחה ----------
function sent(res, mailId) {
  const id = res?.key?.id;
  if (!id) return;
  bridgeSent.add(id);
  if (bridgeSent.size > 3000) bridgeSent.clear();
  store.receipts[id] = { mail: mailId || null, level: 1, at: Date.now() };
  save();
  status.sent++;
}
export async function sendText(code, text, mailId) {
  if (!status.connected) throw new Error("הגשר לא מחובר כרגע לוואטסאפ");
  sent(await sock.sendMessage(jidFor(code), { text }), mailId);
}
// קובץ מהמייל → וואטסאפ. תמונה שאינה JPEG מומרת ל-JPEG (אם ffmpeg מותקן), כדי שתוצג בכל טלפון
export async function sendFile(code, { bytes, mime, name, caption }, mailId) {
  if (!status.connected) throw new Error("הגשר לא מחובר כרגע לוואטסאפ");
  if (bytes.length > usageLeft()) throw new Error("הגעת למכסת התעבורה החודשית לקבצים (OUTGOING_MB_PER_MONTH)");
  let content;
  if (/^image\//.test(mime) && !/gif/.test(mime)) {
    if (!/jpe?g/.test(mime)) bytes = (await toJpeg(bytes)) || bytes;
    content = { image: bytes, mimetype: "image/jpeg", caption };
  } else if (/^video\//.test(mime)) content = { video: bytes, mimetype: mime, caption };
  else if (/^audio\//.test(mime)) content = { audio: bytes, mimetype: mime };
  else content = { document: bytes, mimetype: mime, fileName: name || "file", caption };
  addUsage(bytes.length);
  sent(await sock.sendMessage(jidFor(code), content), mailId);
}
function toJpeg(buf) {
  const tmp = path.join(os.tmpdir(), "img-" + Date.now());
  fs.writeFileSync(tmp, buf);
  return new Promise((res) => {
    const p = spawn("ffmpeg", ["-y", "-loglevel", "error", "-i", tmp, "-q:v", "3", tmp + ".jpg"]);
    const done = (ok) => {
      const out = ok && fs.existsSync(tmp + ".jpg") ? fs.readFileSync(tmp + ".jpg") : null;
      fs.rmSync(tmp, { force: true });
      fs.rmSync(tmp + ".jpg", { force: true });
      res(out);
    };
    p.on("close", (c) => done(c === 0));
    p.on("error", () => done(false));
  });
}

// ---------- פקודות ניהול (מגיעות מהמייל) ----------
export async function relink(mode) {
  if (status.connected) return "הגשר כבר מחובר לוואטסאפ. כדי לקשר מספר אחר, שלחו קודם את הפקודה \"נתק\".";
  if (mode === "code" && !PHONE) return "כדי לקבל קוד צריך למלא PHONE בקובץ .env (מספר בפורמט בינלאומי, ספרות בלבד). אפשר לשלוח \"ברקוד\" במקום.";
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  pairMode = mode;
  paused = false;
  restart();
  return mode === "code" ? "מבקש קוד קישור. הוא יגיע במייל נפרד תוך כמה שניות." : "מבקש ברקוד. הוא יגיע במייל נפרד תוך כמה שניות.";
}
export async function reconnect() {
  paused = false;
  restart();
  return "מתחבר מחדש. אם לא יגיע מייל \"החיבור חזר\", שלחו \"מצב\" בעוד דקה.";
}
export async function logout() {
  if (!status.connected) return "הגשר לא מחובר כרגע, אין מה לנתק.";
  manualLogout = true;
  await sock.logout().catch(() => {});
  return "מנתק את הגשר מוואטסאפ.";
}

// התראה במייל כשהחיבור נופל ולא חוזר תוך ALERT_AFTER_MINUTES (במצב סינון)
setInterval(() => {
  if (!FILTERED || status.connected || paused || status.pairing || !downSince || alerted) return;
  if (Date.now() - downSince < ALERT_AFTER_MIN * 60000) return;
  alerted = true;
  notice(`⚠️ הגשר לא מחובר לוואטסאפ כבר ${ALERT_AFTER_MIN} דקות, וממשיך לנסות. הודעות חדשות יגיעו כשהחיבור יחזור.\nאפשר לשלוח את הפקודה "חבר מחדש", או "מצב" לבדיקה.`).catch(() => {});
}, 60000);
