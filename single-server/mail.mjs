// הצד של ג'ימייל:
//  • הודעת וואטסאפ נכנסת → מייל בשרשור קבוע לכל איש קשר / קבוצה
//  • מייל ששלחת לכתובת <שם>+wa<מספר>@<הדומיין שלך> → הודעת וואטסאפ (טקסט וקבצים)
//  • מייל לכתובת <שם>+wabridge@<הדומיין שלך> → פקודת ניהול (מצב, חבר מחדש, ברקוד, קוד, נתק)
//  • אישורי קריאה ✓ / ✓✓ / 🔵 כתוויות על התשובות ששלחת
import fs from "node:fs";
import { gm, insertMail, gmailLabel, encodeHeader, myEmail, driveFolder, uploadFile, purgeOld } from "./google.mjs";
import { store, save, contact } from "./store.mjs";
import { status, sendText, sendFile, relink, reconnect, logout } from "./whatsapp.mjs";

const AT = String.fromCharCode(64);
const LABEL = process.env.MAIL_LABEL || "וואטסאפ";
const GROUP_LABEL = LABEL + "/קבוצות";
const SYSTEM_LABEL = LABEL + "/מערכת";
const CATEGORY = process.env.MAIL_CATEGORY === "none" ? null : process.env.MAIL_CATEGORY || "CATEGORY_FORUMS";
const ATTACH_MAX = Number(process.env.ATTACH_MAX_MB || 15) * 1024 * 1024;
const DRIVE_FOLDER = process.env.DRIVE_FOLDER || "וואטסאפ - קבצים";
const DRIVE_DAYS = Number(process.env.DRIVE_KEEP_DAYS || 15);
const STATUS_LABELS = { 1: LABEL + "/✓ נשלח", 2: LABEL + "/✓✓ נמסר", 3: LABEL + "/🔵 נקרא" };
const STATUS_COLORS = { 1: "#999999", 2: "#4a86e8", 3: "#16a766" };

const ilTime = (d) => d.toLocaleString("he-IL", { timeZone: "Asia/Jerusalem", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
async function addr(tag) {
  const [u, d] = (await myEmail()).split(AT);
  return `${u}+${tag}${AT}${d}`;
}
async function plusRe() {
  const [u, d] = (await myEmail()).split(AT);
  return new RegExp(`${esc(u)}\\+(wa[gl]?[\\dx]{6,40}|wabridge)${esc(AT + d)}`, "i");
}

// ---------- וואטסאפ → מייל ----------
async function insertForContact(code, name, body, { files = [], fromMe = false, msgKey, when = new Date(), system = false } = {}) {
  const c = contact(code);
  if (name && c.name !== name) { c.name = name; save(); }
  const title = c.name || (system ? "גשר וואטסאפ" : "+" + code);
  const me = await myEmail();
  const peer = `${encodeHeader(title + (system ? "" : " · וואטסאפ"))} <wa-${code}${AT}whatsapp.bridge>`;
  const msgId = `<wa.${String(msgKey || Date.now()).replace(/[^\w.-]/g, "")}${AT}whatsapp-to-email>`;
  const headers = [
    fromMe ? `From: ${me}` : `From: ${peer}`,
    fromMe ? `To: ${peer}` : `To: ${me}`,
    `Reply-To: ${await addr(system ? "wabridge" : "wa" + code)}`,
    `Subject: ${encodeHeader((system ? "" : "וואטסאפ: ") + title)}`,
    `Date: ${when.toUTCString()}`,
    `Message-ID: ${msgId}`,
    "MIME-Version: 1.0",
  ];
  if (c.lastMsgId) headers.push(`In-Reply-To: ${c.lastMsgId}`, `References: ${c.lastMsgId}`);
  const labelIds = [await gmailLabel(system ? SYSTEM_LABEL : LABEL)];
  if (!fromMe) labelIds.push("INBOX", "UNREAD");
  if (CATEGORY) labelIds.push(CATEGORY);
  if (code.startsWith("g")) labelIds.push(await gmailLabel(GROUP_LABEL, "#a479e2"));
  const res = await insertMail({ headers, body, files, threadId: c.threadId, labelIds });
  if (c.threadId !== res.threadId || !c.lastMsgId) { c.threadId = res.threadId; c.lastMsgId = msgId; save(); }
  return res;
}

// הודעה מהמערכת (חיבור, ברקוד, תשובות לפקודות) — בשרשור "גשר וואטסאפ"
export async function notice(text, files = []) {
  try {
    await insertForContact("system", "גשר וואטסאפ", text + '\n\n—\nפקודות: להשיב למייל הזה במילה אחת — "מצב", "חבר מחדש", "ברקוד", "קוד", "נתק", "עזרה".', { files, system: true, msgKey: "sys." + Date.now() });
  } catch (e) {
    console.log("notice failed:", e.message, "|", text.split("\n")[0]);
  }
}

const LABELS = { image: "🖼️ תמונה", video: "🎬 סרטון", voice: "🎤 הודעה קולית", audio: "🎵 קובץ שמע", document: "📄 קובץ", sticker: "מדבקה" };
export async function deliver(meta, file) {
  const lines = [];
  const files = [];
  const label = LABELS[meta.type];
  try {
    if (meta.group && !meta.fromMe) lines.push(`👤 ${meta.pushName || (meta.senderPhone ? "+" + meta.senderPhone : "משתתף")}:`);
    if (meta.quoted) lines.push("↩️ (בתגובה להודעה קודמת)");
    if (meta.type === "reaction") lines.push(`(הגיב ${meta.text} להודעה)`);
    else if (meta.type === "location") lines.push("📍 מיקום: " + meta.text);
    else if (meta.type === "contacts") lines.push("👤 איש קשר: " + meta.text);
    else if (meta.type === "poll") lines.push("📊 סקר: " + meta.text);
    else if (label) {
      if (meta.text) lines.push(meta.text);
      if (file) {
        // תמונות, קוליות ומדבקות — מצורפות למייל. סרטונים, מסמכים וקבצים גדולים — לדרייב, עם כפתור
        if (["image", "voice", "audio", "sticker"].includes(meta.type) && file.size <= ATTACH_MAX) {
          files.push({ name: file.name, mime: file.mime, bytes: fs.readFileSync(file.path) });
          if (!meta.text) lines.push(label + " (מצורף)");
        } else {
          store.driveFolder = await driveFolder(DRIVE_FOLDER, store.driveFolder);
          const up = await uploadFile(file.path, file.name, file.mime, store.driveFolder);
          lines.push(`[[BTN|▶️ ${meta.type === "video" ? "לצפייה בסרטון" : "לפתיחת הקובץ"} (${Math.max(1, Math.round(up.size / 1e6))}MB)|${up.link}]]`);
        }
      } else if (meta.tooBig) lines.push(`${label} גדול מדי (${meta.tooBig}MB) — לא צורף`);
      else lines.push(`${label} (לא הצלחתי להוריד${meta.mediaError ? ": " + meta.mediaError : ""})`);
    } else lines.push(meta.text || "(הודעה ריקה)");
  } finally {
    if (file) fs.rmSync(file.path, { force: true }); // לא משאירים קבצים בדיסק של השרת
  }
  const when = new Date(meta.timestamp * 1000);
  const name = meta.group ? meta.groupName : meta.fromMe ? "" : meta.pushName;
  const who = meta.fromMe ? "📱 נשלח מהטלפון שלך" : meta.group ? `קבוצה: ${meta.groupName}` : `${meta.pushName || contact(meta.chat).name || "+" + meta.chat}${meta.senderPhone ? " · +" + meta.senderPhone : ""}`;
  const body = lines.join("\n") + `\n\n—\n${who} · ${ilTime(when)}${meta.fromMe ? "" : "\nלתשובה בוואטסאפ: פשוט להשיב למייל הזה."}`;
  await insertForContact(meta.chat, name, body, { files, fromMe: meta.fromMe, msgKey: "in." + meta.id, when });
}

// ---------- אישורי קריאה כתוויות ----------
export async function onReceipt(mailId, level) {
  const ids = {};
  for (const l of [1, 2, 3]) ids[l] = await gmailLabel(STATUS_LABELS[l], STATUS_COLORS[l]);
  const all = Object.values(ids);
  if (level === 1) {
    // תשובה חדשה בשיחה: מורידים את הסטטוס מהתשובות הקודמות, כדי שיוצג רק המצב של האחרונה
    const m = await gm(`messages/${mailId}?format=minimal`);
    await gm(`threads/${m.threadId}/modify`, { method: "POST", json: { removeLabelIds: all } }).catch(() => {});
  }
  await gm(`messages/${mailId}/modify`, { method: "POST", json: { addLabelIds: [ids[level]], removeLabelIds: all.filter((x) => x !== ids[level]) } });
}

// ---------- מייל → וואטסאפ ----------
const header = (msg, name) => (msg.payload?.headers || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";
const unb64 = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
function extractText(p) {
  if (!p) return "";
  if (p.mimeType === "text/plain" && p.body?.data) return unb64(p.body.data).toString("utf8");
  for (const part of p.parts || []) {
    const t = extractText(part);
    if (t) return t;
  }
  if (p.mimeType === "text/html" && p.body?.data)
    return unb64(p.body.data).toString("utf8").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ");
  return "";
}
// מוריד את הציטוט של ההודעה הקודמת (ג'ימייל מצרף אותו לכל תשובה)
function stripQuoted(t) {
  const out = [];
  for (const line of t.replace(/\r/g, "").split("\n")) {
    const s = line.replace(/[‎‏‪-‮⁦-⁩]/g, "").trim();
    if (/^On .+wrote:?$/.test(s) || /^On .+, .+ at .+/.test(s) || /^בתאריך .+(מאת|כתב)/.test(s) || /כתב\/?ה?:$/.test(s) || /^-----Original Message/.test(s) || /^—$/.test(s)) break;
    if (/^>/.test(s) || /^\[image: [^\]]*\]$/.test(s)) continue;
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
// קבצים חדשים במייל: מצורפים, ותמונות שהודבקו בגוף ההודעה (לא תמונות מתוך הציטוט)
function newMedia(payload) {
  const parts = [];
  const walk = (p) => { if (!p) return; parts.push(p); for (const q of p.parts || []) walk(q); };
  walk(payload);
  const htmlPart = parts.find((p) => p.mimeType === "text/html" && p.body?.data);
  const html = htmlPart ? unb64(htmlPart.body.data).toString("utf8") : "";
  const fresh = html.split(/class="gmail_quote/)[0];
  const out = [];
  for (const p of parts) {
    if (!p.body?.attachmentId || !p.filename) continue;
    const h = Object.fromEntries((p.headers || []).map((x) => [x.name.toLowerCase(), x.value]));
    const cid = (h["content-id"] || "").replace(/[<>]/g, "");
    const inline = /^inline/i.test(h["content-disposition"] || "") || (cid && html.includes("cid:" + cid));
    if (inline && !(cid && fresh.includes("cid:" + cid))) continue;
    out.push({ att: p.body.attachmentId, mime: p.mimeType || "application/octet-stream", name: p.filename });
  }
  return out.slice(0, 10);
}

// העותק שהגיע לתיבה הנכנסת (כי שלחת לכתובת פלוס של עצמך) — יוצא מהתיבה ומקבל את התווית
async function archiveSelfCopy(msg, labelName) {
  const labelId = await gmailLabel(labelName);
  const mid = header(msg, "Message-ID");
  if (mid) {
    const { messages = [] } = await gm("messages?q=" + encodeURIComponent(`rfc822msgid:${mid} in:inbox`));
    for (const { id } of messages) if (id !== msg.id) await gm(`messages/${id}/modify`, { method: "POST", json: { removeLabelIds: ["INBOX", "UNREAD"], addLabelIds: [labelId] } });
  }
  await gm(`messages/${msg.id}/modify`, { method: "POST", json: { addLabelIds: [labelId] } });
}

async function handleReply(msg, code) {
  const text = stripQuoted(extractText(msg.payload));
  const media = newMedia(msg.payload);
  await archiveSelfCopy(msg, LABEL);
  if (!text && !media.length) return;
  const c = contact(code);
  // מה שנשלח מהמייל מופיע גם בשרשור של איש הקשר
  if (!c.threadId) { c.threadId = msg.threadId; save(); }
  else if (c.threadId !== msg.threadId) await insertForContact(code, "", "📤 " + (text || `📎 ${media.length} קבצים`), { fromMe: true, msgKey: "out." + msg.id });
  if (store.sentOut.includes(msg.id)) return;
  store.sentOut.push(msg.id);
  save();
  try {
    if (media.length) {
      for (let i = 0; i < media.length; i++) {
        const j = await gm(`messages/${msg.id}/attachments/${media[i].att}`);
        await sendFile(code, { bytes: unb64(j.data), mime: media[i].mime, name: media[i].name, caption: i ? undefined : text.slice(0, 1000) || undefined }, i ? null : msg.id);
      }
    } else await sendText(code, text.slice(0, 4000), msg.id);
  } catch (e) {
    await insertForContact(code, "", "⚠️ השליחה בוואטסאפ נכשלה: " + String(e.message || e).slice(0, 200) + "\n\n" + text, { msgKey: "err." + msg.id });
  }
}

// ---------- פקודות ניהול ----------
const HELP =
  "פקודות (שולחים מייל לכתובת של הגשר, או משיבים למייל מהגשר, במילה אחת):\n" +
  "• מצב — האם הגשר מחובר, ממתי, וכמה הודעות עברו\n" +
  "• חבר מחדש — ניתוק וחיבור מחדש לוואטסאפ (בלי לקשר מחדש)\n" +
  "• ברקוד — קישור הגשר לוואטסאפ בסריקת ברקוד\n" +
  "• קוד — קישור בקוד שמקלידים בטלפון (צריך PHONE ב-.env)\n" +
  "• נתק — ניתוק הגשר מחשבון הוואטסאפ";
async function handleCommand(msg) {
  await archiveSelfCopy(msg, SYSTEM_LABEL);
  const word = (header(msg, "Subject") + " " + stripQuoted(extractText(msg.payload)))
    .replace(/^(re|fw|fwd|תשובה|השב)\s*:\s*/i, "")
    .toLowerCase();
  const has = (...w) => w.some((x) => word.includes(x));
  let reply;
  // הסדר חשוב: "חבר מחדש" נבדק לפני "ברקוד"/"קוד", ו"מצב" אחרון (כי הוא מופיע גם בכותרות)
  if (has("נתק", "logout", "unlink")) reply = await logout();
  else if (has("חבר מחדש", "reconnect")) reply = await reconnect();
  else if (has("ברקוד", "qr")) reply = await relink("qr");
  else if (/(^|[^ר])קוד|\bcode\b/.test(word)) reply = await relink("code");
  else if (has("עזרה", "help")) reply = HELP;
  else if (has("מצב", "status")) {
    reply = status.connected
      ? `✅ מחובר לוואטסאפ (${(status.me || "").split(/[:@]/)[0]}) מאז ${ilTime(new Date(status.since))}.`
      : status.pairing ? "⏳ ממתין לסריקת ברקוד / הקלדת קוד." : "⚠️ לא מחובר לוואטסאפ כרגע.";
    reply += `\nהתקבלו ${status.received} הודעות ונשלחו ${status.sent} מאז ההפעלה האחרונה של השרת.`;
    if (status.lastError) reply += `\nשגיאה אחרונה: ${status.lastError}`;
  } else reply = "לא זיהיתי פקודה.\n\n" + HELP;
  await notice(reply);
}

// ---------- בדיקת מיילים יוצאים, כל כמה שניות ----------
let busy = false;
export async function pollSent() {
  if (busy) return;
  busy = true;
  try {
    const re = await plusRe();
    const { messages = [] } = await gm("messages?q=" + encodeURIComponent("in:sent newer_than:2d") + "&maxResults=20");
    const fresh = messages.filter(({ id }) => !store.doneMail.includes(id)).reverse(); // מהישן לחדש
    if (!store.primed) {
      // הפעלה ראשונה: מיילים ישנים לא נשלחים
      store.doneMail.push(...messages.map((m) => m.id));
      store.primed = true;
      save();
      return;
    }
    for (const { id } of fresh) {
      store.doneMail.push(id);
      save();
      const msg = await gm(`messages/${id}?format=full`);
      const to = [header(msg, "To"), header(msg, "Cc"), header(msg, "Bcc")].join(",");
      const m = to.match(re);
      if (!m) continue;
      if (m[1].toLowerCase() === "wabridge") await handleCommand(msg);
      else await handleReply(msg, m[1].slice(2).toLowerCase());
    }
  } catch (e) {
    status.lastError = "mail: " + String(e.message || e).slice(0, 150);
  } finally {
    busy = false;
  }
}

export async function purgeDrive() {
  try {
    const f = await driveFolder(DRIVE_FOLDER, store.driveFolder);
    store.driveFolder = f;
    save();
    await purgeOld(f, DRIVE_DAYS);
  } catch (e) {
    status.lastError = "drive cleanup: " + e.message;
  }
}

