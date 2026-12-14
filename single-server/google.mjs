// גישה לג'ימייל ולדרייב (Gmail API + Drive API) עם OAuth של חשבון הגוגל שלך.
// הפרטים נקראים מקובץ ההגדרות (.env) — ראו .env.example.
import fs from "node:fs";

const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } = process.env;
let tok = null;
let me = null;

// מפתח גישה קצר-מועד מתוך ה-refresh token (מתחדש אוטומטית כל ~45 דקות)
export async function googleToken() {
  if (tok && tok.exp > Date.now() + 120000) return tok.value;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN) throw new Error("missing Google OAuth settings in .env");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, refresh_token: GOOGLE_REFRESH_TOKEN, grant_type: "refresh_token" }),
  });
  if (!r.ok) throw new Error("google token " + r.status + " " + (await r.text()).slice(0, 150));
  const j = await r.json();
  tok = { value: j.access_token, exp: Date.now() + Math.min((j.expires_in || 3600) * 1000, 45 * 60000) };
  return tok.value;
}
// כתובת התיבה — של חשבון הגוגל המחובר (התשובות נשלחות לכתובות פלוס שלה)
export async function myEmail() {
  if (!me) me = (await gapi("https://gmail.googleapis.com/gmail/v1/users/me/profile")).emailAddress;
  return me;
}

export async function gapi(url, opts = {}) {
  const token = await googleToken();
  const r = await fetch(url, { ...opts, headers: { authorization: "Bearer " + token, ...(opts.headers || {}) } });
  if (!r.ok) throw new Error(`google ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? {} : r.json();
}
// קיצור לג'ימייל: gm("messages?q=...") או gm("messages/ID/modify", { method: "POST", json: {...} })
export function gm(p, opts = {}) {
  const o = { ...opts };
  if (o.json) { o.body = JSON.stringify(o.json); o.headers = { "content-type": "application/json", ...(o.headers || {}) }; delete o.json; }
  return gapi("https://gmail.googleapis.com/gmail/v1/users/me/" + p, o);
}

// ---------- דרייב ----------
const folderCache = new Map();
export async function driveFolder(name, known) {
  if (folderCache.has(name)) return folderCache.get(name);
  let id = known || null;
  if (!id) {
    const q = encodeURIComponent(`name='${name.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    id = (await gapi(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`)).files?.[0]?.id;
  }
  if (!id)
    id = (await gapi("https://www.googleapis.com/drive/v3/files?fields=id", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder" }),
    })).id;
  folderCache.set(name, id);
  return id;
}

// העלאת קובץ מהדיסק לדרייב (בזרימה, בלי לטעון את כולו לזיכרון)
export async function uploadFile(path, name, mime, folderId) {
  const size = fs.statSync(path).size;
  const token = await googleToken();
  const init = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink,size", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-upload-content-type": mime, "x-upload-content-length": String(size) },
    body: JSON.stringify({ name, parents: [folderId] }),
  });
  if (!init.ok) throw new Error("drive init " + init.status + " " + (await init.text()).slice(0, 150));
  const loc = init.headers.get("location");
  const up = await fetch(loc, {
    method: "PUT",
    headers: { "content-type": mime, "content-length": String(size) },
    body: fs.createReadStream(path),
    duplex: "half",
  });
  if (!up.ok) throw new Error("drive upload " + up.status);
  const f = await up.json();
  return { id: f.id, size, link: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view` };
}

// מחיקה לצמיתות של קבצים ישנים מתיקייה (רק קבצים שהמערכת עצמה העלתה)
export async function purgeOld(folderId, days) {
  const before = new Date(Date.now() - days * 86400000).toISOString();
  const q = encodeURIComponent(`'${folderId}' in parents and createdTime < '${before}'`);
  const { files = [] } = await gapi(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=100`);
  for (const f of files) await gapi(`https://www.googleapis.com/drive/v3/files/${f.id}`, { method: "DELETE" }).catch(() => {});
  return files.length;
}

// ---------- ג'ימייל ----------
const b64 = (buf) => Buffer.from(buf).toString("base64");
const wrap = (s) => s.replace(/.{76}/g, "$&\r\n");
export const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(Buffer.from(s, "utf8"))}?=`);

// גוף מייל בעברית מימין לשמאל. [[BTN|טקסט|קישור]] הופך לכפתור כחול.
export function bodyPart(text) {
  const btns = [];
  text = text.replace(/\[\[BTN\|([^|\]]+)\|([^\]]+)\]\]/g, (_, label, url) => { btns.push({ label, url }); return `§§BTN${btns.length - 1}§§`; });
  const plain = text.replace(/§§BTN(\d+)§§/g, (_, i) => `${btns[i].label}: ${btns[i].url}`);
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html =
    '<div dir="rtl" style="direction:rtl;text-align:right;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6">' +
    esc(text)
      .replace(/(https?:\/\/[^\s<)]+|(?<![\w/])wa\.me\/[^\s<)]+)/g, (u) => `<a href="${u.startsWith("http") ? u : "https://" + u}" dir="ltr">${u}</a>`)
      .replace(/━+/g, '<hr style="border:none;border-top:1px solid #ccc">')
      .replace(/\n/g, "<br>")
      .replace(/§§BTN(\d+)§§/g, (_, i) => `<a href="${btns[i].url}" style="display:inline-block;background:#1a73e8;color:#fff;text-decoration:none;padding:8px 18px;border-radius:6px;margin:4px 0;font-weight:bold">${esc(btns[i].label)}</a>`) +
    "</div>";
  const alt = "alt" + Math.random().toString(36).slice(2);
  const enc = (s) => wrap(b64(Buffer.from(s, "utf8")));
  return (
    `Content-Type: multipart/alternative; boundary="${alt}"\r\n\r\n` +
    `--${alt}\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${enc(plain)}\r\n` +
    `--${alt}\r\nContent-Type: text/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${enc(html)}\r\n` +
    `--${alt}--`
  );
}

// הכנסת מייל לתיבה (לא שליחה): headers + גוף + קבצים מצורפים, בשרשור נתון. מחזיר { id, threadId }
export async function insertMail({ headers, body, files = [], threadId, labelIds }) {
  const parts = [];
  if (!files.length) parts.push(Buffer.from(headers.join("\r\n") + "\r\n" + bodyPart(body)));
  else {
    const bd = "wab" + Math.random().toString(36).slice(2);
    parts.push(Buffer.from(headers.join("\r\n") + `\r\nContent-Type: multipart/mixed; boundary="${bd}"\r\n\r\n--${bd}\r\n` + bodyPart(body)));
    for (const f of files) {
      parts.push(Buffer.from(`\r\n--${bd}\r\nContent-Type: ${f.mime}; name="${encodeHeader(f.name)}"\r\nContent-Disposition: attachment; filename="${encodeHeader(f.name)}"\r\nContent-Transfer-Encoding: base64\r\n\r\n`));
      parts.push(Buffer.from(wrap(b64(f.bytes))));
    }
    parts.push(Buffer.from(`\r\n--${bd}--\r\n`));
  }
  const doInsert = async (tid) => {
    const bd = "meta" + Math.random().toString(36).slice(2);
    const meta = JSON.stringify(tid ? { threadId: tid, labelIds } : { labelIds });
    const token = await googleToken();
    return fetch("https://gmail.googleapis.com/upload/gmail/v1/users/me/messages?uploadType=multipart&internalDateSource=dateHeader", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": `multipart/related; boundary=${bd}` },
      body: Buffer.concat([Buffer.from(`--${bd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bd}\r\nContent-Type: message/rfc822\r\n\r\n`), ...parts, Buffer.from(`\r\n--${bd}--`)]),
    });
  };
  let r = await doInsert(threadId);
  if (!r.ok && threadId) r = await doInsert(null); // השרשור נמחק (גם מהאשפה) — פותחים שרשור חדש
  if (!r.ok) throw new Error("gmail insert " + r.status + " " + (await r.text()).slice(0, 200));
  return r.json();
}

// תווית בג'ימייל (נוצרת אם לא קיימת). תוויות עם "/" מופיעות מקוננות
const labelCache = new Map();
export async function gmailLabel(name, color = "#16a766") {
  if (labelCache.has(name)) return labelCache.get(name);
  const { labels = [] } = await gm("labels");
  let id = labels.find((l) => l.name === name)?.id;
  if (!id) id = (await gm("labels", { method: "POST", json: { name, labelListVisibility: "labelShow", messageListVisibility: "show", color: { backgroundColor: color, textColor: "#ffffff" } } })).id;
  labelCache.set(name, id);
  return id;
}
