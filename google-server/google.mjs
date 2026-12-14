// גישה לג'ימייל ולדרייב מהשרת בגוגל.
// התעבורה מכאן ל-Gmail ול-Google Drive לא מחויבת בגוגל קלאוד (לפי מחירון הרשת של גוגל),
// לכן כל הקבצים הכבדים עולים מכאן ישירות — ולא דרך Cloudflare.
// מפתח הגישה (קצר-מועד) מתקבל מה-Worker ב-Cloudflare (/link-token); המפתח הקבוע לא נשמר בשרת הזה.
import fs from "node:fs";

const { BRIDGE_URL, LINK_KEY } = process.env;
let tok = null;

export async function googleToken() {
  if (tok && tok.exp > Date.now() + 120000) return tok.value;
  const r = await fetch(`${BRIDGE_URL}/link-token`, { headers: { "x-link-key": LINK_KEY } });
  if (!r.ok) throw new Error("link-token " + r.status);
  const j = await r.json();
  tok = { value: j.access_token, exp: Math.min(j.exp || 0, Date.now() + 45 * 60000), me: j.me };
  return tok.value;
}
export async function myEmail() {
  await googleToken();
  return tok.me;
}

export async function gapi(url, opts = {}) {
  const token = await googleToken();
  const r = await fetch(url, { ...opts, headers: { authorization: "Bearer " + token, ...(opts.headers || {}) } });
  if (!r.ok) throw new Error(`google ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? {} : r.json();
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
