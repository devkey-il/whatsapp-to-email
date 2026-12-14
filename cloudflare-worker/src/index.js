import { outbox } from "./outbox.js";
export { Outbox } from "./outbox.js";
// גשר וואטסאפ ↔ מייל — החלק שרץ ב-Cloudflare Workers.
// שני מקורות להודעות וואטסאפ:
//   1. WhatsApp Cloud API של מטא (webhook ב-/webhook)
//   2. "מכשיר מקושר" בשרת בגוגל (תיקיית google-server), ששולח לכאן ל-/ingest
// כל הודעה נכנסת מוכנסת לג'ימייל, בשרשור קבוע לכל איש קשר / קבוצה. הודעות קוליות מתומללות (Workers AI).
// תשובה למייל נשלחת לכתובת <user>+wa<מספר>@<domain> — הגשר קולט אותה ושולח בוואטסאפ
// (רק כשהשליחה מופעלת: KV wa:send_enabled = "1", דרך /send-on).
// ההגדרות והסודות — ראו .dev.vars.example ו-wrangler.toml.example.

const GRAPH = "https://graph.facebook.com/v23.0";
const LABEL = "וואטסאפ";
const MAX_MEDIA = 15 * 1024 * 1024;

const plusAddr = (env, waId) => {
  const [u, d] = env.ME_EMAIL.split("@");
  return `${u}+wa${waId}@${d}`;
};
const plusRe = (env) => {
  const [u, d] = env.ME_EMAIL.split("@");
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${esc(u)}\\+wa([gl]?[\\dx]{6,40})@${esc(d)}`, "i");
};

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/webhook" && req.method === "GET") {
      if (url.searchParams.get("hub.mode") === "subscribe" && url.searchParams.get("hub.verify_token") === env.WA_VERIFY_TOKEN)
        return new Response(url.searchParams.get("hub.challenge") || "", { status: 200 });
      return new Response("forbidden", { status: 403 });
    }
    if (url.pathname === "/webhook" && req.method === "POST") {
      const raw = await req.text();
      if (env.WA_APP_SECRET && !(await validSig(env.WA_APP_SECRET, raw, req.headers.get("x-hub-signature-256"))))
        return new Response("bad signature", { status: 401 });
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return new Response("bad json", { status: 400 });
      }
      ctx.waitUntil(handleWebhook(env, body).catch((e) => logErr(env, "webhook", e)));
      return new Response("ok");
    }
    if (url.pathname === "/oauth/callback") return oauthCallback(req, env, url);
    if (url.pathname === "/link-token") {
      if (!env.LINK_KEY || req.headers.get("x-link-key") !== env.LINK_KEY) return new Response("forbidden", { status: 403 });
      // מפתח גישה קצר-מועד לג'ימייל/דרייב — השרת בגוגל לא מחזיק את המפתח הקבוע
      _tok = null;
      const token = await googleToken(env);
      return new Response(JSON.stringify({ access_token: token, exp: _tok?.exp || Date.now() + 3000000, me: env.ME_EMAIL }), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/link-reply" && req.method === "POST") {
      if (!env.LINK_KEY || req.headers.get("x-link-key") !== env.LINK_KEY) return new Response("forbidden", { status: 403 });
      const { id } = await req.json();
      if (!/^[0-9a-f]{8,24}$/.test(id || "")) return new Response("bad id", { status: 400 });
      await processReplies(env, id).catch((e) => logErr(env, "link-reply", e));
      return new Response("ok");
    }
    if (url.pathname === "/link-status" && req.method === "POST") {
      if (!env.LINK_KEY || req.headers.get("x-link-key") !== env.LINK_KEY) return new Response("forbidden", { status: 403 });
      const { id, status } = await req.json();
      if (!STATUS_LABELS[status]) return new Response("bad", { status: 400 });
      const mail = /^[0-9a-f]{8,24}$/.test(id || "") ? id : null;
      if (mail) await markStatus(env, mail, status).catch((e) => logErr(env, "link-status", e));
      return new Response("ok");
    }
    if (url.pathname === "/link-pair") {
      if (!env.LINK_KEY || req.headers.get("x-link-key") !== env.LINK_KEY) return new Response("forbidden", { status: 403 });
      const want = !!(await env.AGENT_KV.get("wa:pair_req"));
      if (want) await env.AGENT_KV.delete("wa:pair_req");
      return new Response(JSON.stringify({ want }), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/pair-request") {
      // קישור מהמייל / מנהל: בקשת קוד קישור חדש
      const tok = await env.AGENT_KV.get("wa:pair_token");
      if (url.searchParams.get("key") !== env.ADMIN_KEY && (!tok || url.searchParams.get("t") !== tok)) return new Response("not found", { status: 404 });
      await env.AGENT_KV.put("wa:pair_req", "1", { expirationTtl: 600 });
      return new Response(`<!doctype html><meta charset=utf-8><body dir=rtl style="font-family:sans-serif;padding:40px;font-size:20px">✅ ביקשתי קוד קישור חדש. תוך דקה יגיע אליך מייל עם הקוד.</body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/link-outbox") {
      if (!env.LINK_KEY || req.headers.get("x-link-key") !== env.LINK_KEY) return new Response("forbidden", { status: 403 });
      if (req.method === "POST") {
        // אישור/כישלון שליחה: { done: [ids], failed: [{id, error}] }. ההודעות כבר יצאו מהתור כשנמסרו.
        const { failed = [] } = await req.json();
        for (const f of failed.slice(0, 5)) {
          const it = await outbox(env).info(f.id);
          if (it) await notifySelf(env, it.chat, "⚠️ השליחה בוואטסאפ נכשלה: " + f.error + "\n\n" + it.text).catch(() => {});
        }
        return new Response("ok");
      }
      // כל הודעה נמסרת פעם אחת בלבד, ויוצאת מהתור באותו רגע
      const box = await outbox(env).claim();
      return new Response(JSON.stringify(box), { headers: { "content-type": "application/json" } });
    }
    if ((url.pathname === "/ingest" || url.pathname === "/link-notify") && req.method === "POST") {
      if (!env.LINK_KEY || req.headers.get("x-link-key") !== env.LINK_KEY) return new Response("forbidden", { status: 403 });
      try {
        await (url.pathname === "/ingest" ? ingestLink(env, req) : linkNotify(env, req));
        return new Response("ok");
      } catch (e) {
        await logErr(env, url.pathname, e);
        return new Response("error: " + e.message, { status: 500 });
      }
    }
    if (url.searchParams.get("key") !== env.ADMIN_KEY) return new Response("not found", { status: 404 });
    if (url.pathname === "/oauth/start") return oauthStart(env, url);
    if (url.pathname === "/google-status") return json({ connected: !!(await env.AGENT_KV.get("google_refresh_token")), scopes: ((await env.AGENT_KV.get("google_scopes")) || "").split(" ").map((s) => s.split("/").pop()) });

    if (url.pathname === "/test") {
      const fake = {
        entry: [{ changes: [{ value: {
          contacts: [{ profile: { name: "Example Contact" }, wa_id: url.searchParams.get("from") || "9725XXXXXXXX" }],
          messages: [{ from: url.searchParams.get("from") || "9725XXXXXXXX", id: "test." + Date.now(), timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: url.searchParams.get("text") || "הודעת בדיקה מהגשר 👋" } }],
        } }] }],
      };
      await handleWebhook(env, fake);
      return json({ ok: true });
    }
    if (url.pathname === "/send-on") { await env.AGENT_KV.put("wa:send_enabled", "1"); return json({ send: true }); }
    if (url.pathname === "/send-off") { await env.AGENT_KV.delete("wa:send_enabled"); return json({ send: false }); }
    if (url.pathname === "/errors") return json(JSON.parse((await env.AGENT_KV.get("wa:errors")) || "[]"));
    if (url.pathname === "/run") { await processReplies(env); return json({ ok: true }); }
    return json({
      ok: true,
      send_enabled: !!(await env.AGENT_KV.get("wa:send_enabled")),
      has_token: !!env.WA_TOKEN,
      phone_id: env.WA_PHONE_ID || null,
      log: JSON.parse((await env.AGENT_KV.get("wa:log")) || "[]").slice(0, 20),
    });
  },

  async scheduled(event, env, ctx) {
    // כל 5 דקות: תשובות שנשלחו מהמייל → וואטסאפ (השרת בגוגל מזרז את זה תוך שניות דרך /link-reply)
    ctx.waitUntil(processReplies(env).catch((e) => logErr(env, "cron", e)));
  },
};

// ---------- נכנס: וואטסאפ → מייל ----------
async function handleWebhook(env, body) {
  for (const entry of body.entry || [])
    for (const ch of entry.changes || []) {
      const v = ch.value || {};
      const names = Object.fromEntries((v.contacts || []).map((c) => [c.wa_id, c.profile?.name || ""]));
      for (const m of v.messages || []) {
        if (await env.AGENT_KV.get("wa:seen:" + m.id)) continue;
        await env.AGENT_KV.put("wa:seen:" + m.id, "1", { expirationTtl: 7 * 86400 });
        await deliver(env, m, names[m.from] || "");
      }
      for (const s of v.statuses || [])
        if (s.status === "failed") await notifySelf(env, s.recipient_id, `⚠️ הודעה שנשלחה ל-${s.recipient_id} נכשלה: ${s.errors?.[0]?.title || ""} ${s.errors?.[0]?.error_data?.details || ""}`);
    }
}

async function deliver(env, m, profileName) {
  const waId = m.from;
  const contact = await getContact(env, waId, profileName);
  const lines = [];
  const files = [];
  const t = m.type;
  if (t === "text") lines.push(m.text?.body || "");
  else if (t === "reaction") lines.push(`(הגיב ${m.reaction?.emoji || ""} להודעה)`);
  else if (t === "location") lines.push(`📍 מיקום: ${m.location?.name || ""} ${m.location?.address || ""}\nhttps://maps.google.com/?q=${m.location?.latitude},${m.location?.longitude}`);
  else if (t === "contacts") lines.push("👤 איש קשר:\n" + (m.contacts || []).map((c) => `${c.name?.formatted_name || ""} ${(c.phones || []).map((p) => p.phone).join(", ")}`).join("\n"));
  else if (t === "button") lines.push(m.button?.text || "");
  else if (t === "interactive") lines.push(m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || "");
  else if (["image", "audio", "video", "document", "sticker", "voice"].includes(t)) {
    const media = m[t] || {};
    if (media.caption) lines.push(media.caption);
    const label = { image: "🖼️ תמונה", audio: "🎤 הודעה קולית", voice: "🎤 הודעה קולית", video: "🎬 סרטון", document: "📄 קובץ", sticker: "מדבקה" }[t];
    try {
      const f = await downloadMedia(env, media.id);
      const name = media.filename || `${t}-${m.id.slice(-6)}.${ext(f.mime)}`;
      if (f.bytes.length <= MAX_MEDIA) files.push({ name, mime: f.mime, bytes: f.bytes });
      else lines.push(`${label} גדול מדי לצירוף (${Math.round(f.bytes.length / 1e6)}MB)`);
      if (t === "audio" || t === "voice") {
        let text = "";
        try {
          const out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: b64(f.bytes), language: "he" });
          text = String(out.text || "").trim();
        } catch (e) {
          text = "";
        }
        lines.push(`${label}${text ? " — תמלול:\n" + text : " (מצורפת)"}`);
      } else if (!media.caption) lines.push(label);
    } catch (e) {
      lines.push(`${label} (לא הצלחתי להוריד: ${String(e.message || e).slice(0, 80)})`);
    }
  } else lines.push(`(סוג הודעה שלא נתמך: ${t})`);

  if (m.context?.id) lines.unshift("↩️ (בתגובה להודעה קודמת)");
  const when = new Date(Number(m.timestamp) * 1000);
  const body = lines.join("\n") + `\n\n—\n${contact.name} · +${waId} · ${ilTime(when)}\nלתשובה בוואטסאפ: פשוט להשיב למייל הזה.`;
  await insertMail(env, contact, waId, body, files, m.id, when);
}

// עותק של הודעה ששלחת (ממייל שלא בתוך השרשור) — בתוך השרשור של איש הקשר. מחזיר את מזהה ההודעה במייל.
export async function insertMailRaw(env, waId, text, opts = {}) {
  const contact = await getContact(env, waId, "");
  const token = await googleToken(env);
  const labelId = await labelIdFor(env, token);
  const extra = waId.startsWith("g") ? [await extraLabel(env, token, GROUP_LABEL, "#a479e2")] : [];
  const msgId = opts.msgId || `<wa.sent.${Date.now()}@wa-bridge>`;
  const h = [
    `From: ${encodeHeader(env.ME_NAME || "אני")} <${env.ME_EMAIL}>`,
    `To: ${encodeHeader(contact.name + " · וואטסאפ")} <wa-${waId}@whatsapp.bridge>`,
    `Reply-To: ${plusAddr(env, waId)}`,
    `Subject: ${encodeHeader("וואטסאפ: " + contact.name)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${msgId}`,
    "MIME-Version: 1.0",
  ];
  const raw = h.join("\r\n") + "\r\n" + bodyPart(text);
  const bd = "meta" + Math.random().toString(36).slice(2);
  const doInsert = (tid) =>
    fetch("https://gmail.googleapis.com/upload/gmail/v1/users/me/messages?uploadType=multipart&internalDateSource=dateHeader", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": `multipart/related; boundary=${bd}` },
      body: `--${bd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(tid ? { threadId: tid, labelIds: [labelId, "CATEGORY_FORUMS", ...extra] } : { labelIds: [labelId, "CATEGORY_FORUMS", ...extra] })}\r\n--${bd}\r\nContent-Type: message/rfc822\r\n\r\n${raw}\r\n--${bd}--`,
    });
  let r = await doInsert(contact.threadId);
  if (!r.ok && contact.threadId) r = await doInsert(null);
  if (!r.ok) return null;
  const res = await r.json();
  if (contact.threadId !== res.threadId) {
    contact.threadId = res.threadId;
    await env.AGENT_KV.put("wa:contact:" + waId, JSON.stringify(contact));
  }
  return opts.full ? res : res.id;
}

async function getContact(env, waId, profileName) {
  const key = "wa:contact:" + waId;
  const c = JSON.parse((await env.AGENT_KV.get(key)) || "null") || {};
  const before = c.name;
  if (profileName) c.name = profileName;
  if (!c.name) c.name = "+" + waId;
  // כותבים ל-KV רק כשמשהו השתנה (מכסת כתיבה חינמית: 1,000 ביום)
  if (c.name !== before) await env.AGENT_KV.put(key, JSON.stringify(c));
  return c;
}

async function insertMail(env, contact, waId, body, files, waMsgId, when, fromMe = false) {
  const token = await googleToken(env);
  const labelId = await labelIdFor(env, token);
  const subject = `וואטסאפ: ${contact.name}`;
  const msgId = `<wa.${waMsgId.replace(/[^\w.-]/g, "")}@wa-bridge>`;
  const h = fromMe
    ? [`From: ${encodeHeader(env.ME_NAME || "אני")} <${env.ME_EMAIL}>`, `To: ${encodeHeader(contact.name + " · וואטסאפ")} <wa-${waId}@whatsapp.bridge>`, `Reply-To: ${plusAddr(env, waId)}`]
    : [
    `From: ${encodeHeader(contact.name + " · וואטסאפ")} <wa-${waId}@whatsapp.bridge>`,
    `Reply-To: ${plusAddr(env, waId)}`,
    `To: ${env.ME_EMAIL}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${when.toUTCString()}`,
    `Message-ID: ${msgId}`,
    "MIME-Version: 1.0",
  ];
  if (contact.lastMsgId) h.push(`In-Reply-To: ${contact.lastMsgId}`, `References: ${contact.lastMsgId}`);
  const pieces = [];
  if (!files.length) pieces.push(h.join("\r\n") + "\r\n" + bodyPart(body));
  else {
    const bd = "wab" + Math.random().toString(36).slice(2);
    pieces.push(h.join("\r\n") + `\r\nContent-Type: multipart/mixed; boundary="${bd}"\r\n\r\n--${bd}\r\n` + bodyPart(body));
    for (const f of files) {
      pieces.push(`\r\n--${bd}\r\nContent-Type: ${f.mime}; name="${encodeHeader(f.name)}"\r\nContent-Disposition: attachment; filename="${encodeHeader(f.name)}"\r\nContent-Transfer-Encoding: binary\r\n\r\n`);
      pieces.push(f.bytes);
    }
    pieces.push(`\r\n--${bd}--\r\n`);
  }
  // לשונית "קהילות" בג'ימייל. הודעה שלך (שנשלחה מהטלפון עצמו) — בלי "לא נקרא" ובלי דואר נכנס
  const labelIds = fromMe ? ["CATEGORY_FORUMS", labelId] : ["INBOX", "UNREAD", "CATEGORY_FORUMS", labelId];
  if (waId.startsWith("g")) labelIds.push(await extraLabel(env, token, GROUP_LABEL, "#a479e2"));
  const doInsert = async (tid) => {
    const bd = "meta" + Math.random().toString(36).slice(2);
    const meta = JSON.stringify(tid ? { threadId: tid, labelIds } : { labelIds });
    return fetch("https://gmail.googleapis.com/upload/gmail/v1/users/me/messages?uploadType=multipart&internalDateSource=dateHeader", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": `multipart/related; boundary=${bd}` },
      body: new Blob([`--${bd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bd}\r\nContent-Type: message/rfc822\r\n\r\n`, ...pieces, `\r\n--${bd}--`]),
    });
  };
  let r = await doInsert(contact.threadId);
  if (!r.ok && contact.threadId) r = await doInsert(null);
  if (!r.ok) throw new Error("gmail insert " + r.status + " " + (await r.text()).slice(0, 200));
  const res = await r.json();
  if (contact.threadId !== res.threadId) {
    contact.threadId = res.threadId;
    contact.lastMsgId = msgId;
    await env.AGENT_KV.put("wa:contact:" + waId, JSON.stringify(contact));
  }
}

// ---------- נכנס מהמכשיר המקושר (wa-link) ----------
async function ingestLink(env, req) {
  const form = await req.formData();
  const meta = JSON.parse(form.get("meta"));
  // כפילויות מסוננות בשרת בגוגל (לפי מזהה ההודעה) — כאן לא כותבים על כל הודעה
  const waId = meta.chat;
  const contact = await getContact(env, waId, meta.group ? meta.groupName : meta.fromMe ? "" : meta.pushName);
  const lines = [];
  const files = [];
  const label = { image: "🖼️ תמונה", video: "🎬 סרטון", voice: "🎤 הודעה קולית", audio: "🎵 קובץ שמע", document: "📄 קובץ", sticker: "מדבקה" }[meta.type];
  if (meta.group && !meta.fromMe) lines.push(`👤 ${meta.pushName || (meta.senderPhone ? "+" + meta.senderPhone : "משתתף")}:`);
  if (meta.quoted) lines.push("↩️ (בתגובה להודעה קודמת)");
  if (meta.type === "reaction") lines.push(`(הגיב ${meta.text} להודעה)`);
  else if (meta.type === "location") lines.push("📍 מיקום: " + meta.text);
  else if (meta.type === "contacts") lines.push("👤 איש קשר: " + meta.text);
  else if (meta.type === "poll") lines.push("📊 סקר: " + meta.text);
  else if (label) {
    if (meta.text) lines.push(meta.text);
    let f = form.get("file");
    let fromDrive = null;
    if ((!f || typeof f === "string") && meta.drive?.id) {
      // הקובץ כבר בדרייב. תמונות/קוליות/מדבקות מצורפות למייל; סרטונים וקבצים — כפתור לצפייה בדרייב
      fromDrive = meta.drive;
      if (["image", "voice", "audio", "sticker"].includes(meta.type) && (meta.drive.size || 0) < 15 * 1024 * 1024) {
        const token = await googleToken(env);
        const r = await fetch(`https://www.googleapis.com/drive/v3/files/${meta.drive.id}?alt=media`, { headers: { authorization: "Bearer " + token } });
        if (r.ok) {
          f = new Blob([await r.arrayBuffer()], { type: meta.mime });
          // העותק בדרייב כבר לא נחוץ — המייל מחזיק את הקובץ
          await fetch(`https://www.googleapis.com/drive/v3/files/${meta.drive.id}`, { method: "DELETE", headers: { authorization: "Bearer " + token } }).catch(() => {});
        } else lines.push(`[[BTN|▶️ לפתיחה בדרייב|${meta.drive.link}]]`);
      } else {
        const size = meta.drive.size ? ` (${Math.round(meta.drive.size / 1e6) || 1}MB)` : "";
        lines.push(`[[BTN|▶️ ${meta.type === "video" ? "לצפייה בסרטון" : "לפתיחת הקובץ"}${size}|${meta.drive.link}]]`);
        f = null;
      }
    }
    if (fromDrive && !f) { /* כפתור כבר נוסף */ }
    else if (f && typeof f !== "string") {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const ext = (meta.mime || "").split("/")[1]?.split(";")[0]?.replace("jpeg", "jpg").replace("ogg; codecs=opus", "ogg") || "bin";
      files.push({ name: meta.filename || `${meta.type}-${String(meta.id).slice(-6)}.${ext}`, mime: meta.mime, bytes });
      if (meta.type === "voice" || meta.type === "audio") {
        let t = "";
        try {
          if (bytes.length < 4 * 1024 * 1024) t = String((await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: b64(bytes), language: "he" })).text || "").trim();
        } catch {}
        lines.push(`${label}${t ? " — תמלול:\n" + t : " (מצורפת)"}`);
      } else if (!meta.text) lines.push(label + " (מצורף)");
    } else if (meta.tooBig) lines.push(`${label} גדול מדי (${meta.tooBig}MB) — לא צורף`);
    else lines.push(`${label} (לא הצלחתי להוריד${meta.mediaError ? ": " + meta.mediaError : ""})`);
  } else lines.push(meta.text || "(הודעה ריקה)");

  const when = new Date(meta.timestamp * 1000);
  const who = meta.fromMe ? "📱 נשלח מהטלפון שלך" : meta.group ? `קבוצה: ${meta.groupName}` : `${contact.name}${meta.senderPhone ? " · +" + meta.senderPhone : ""}`;
  const body = lines.join("\n") + `\n\n—\n${who} · ${ilTime(when)}${meta.fromMe ? "" : "\nלתשובה בוואטסאפ: פשוט להשיב למייל הזה."}`;
  await insertMail(env, contact, waId, body, files, "l." + meta.id, when, !!meta.fromMe);
}

async function linkNotify(env, req) {
  const { kind, text, image } = await req.json();
  let tok = await env.AGENT_KV.get("wa:pair_token");
  if (!tok) { tok = crypto.randomUUID().replace(/-/g, ""); await env.AGENT_KV.put("wa:pair_token", tok); }
  const newCode = `${new URL(req.url).origin}/pair-request?t=${tok}`;
  const contact = { name: "גשר וואטסאפ" };
  const msg =
    kind === "qr"
      ? `ברקוד לקישור הוואטסאפ — בתמונה המצורפת.\n\nבטלפון שבו פתוח חשבון הוואטסאפ: וואטסאפ ← שלוש נקודות / הגדרות ← מכשירים מקושרים ← קישור מכשיר ← לסרוק את הברקוד שבתמונה (פותחים את התמונה במחשב).\nהברקוד תקף כדקה. אם פג — לבקש חדש: ${newCode}`
      : kind === "pair"
      ? `קוד הקישור לוואטסאפ: ${text}\n\nבטלפון: WhatsApp Business ← הגדרות ← מכשירים מקושרים ← קישור מכשיר ← "קישור באמצעות מספר טלפון במקום" ← להקליד את הקוד.\nהקוד תקף כמה דקות. אם פג — לבקשת קוד חדש: ${newCode}`
      : kind === "connected"
      ? `✅ הגשר מחובר לוואטסאפ (${text}). מעכשיו הודעות יגיעו למייל.`
      : `⚠️ ${text}\n\nלקישור מחדש — בקשת קוד: ${newCode}`;
  await env.AGENT_KV.put("wa:link_state", JSON.stringify({ kind, text, at: Date.now() }));
  const files = image ? [{ name: "whatsapp-qr.png", mime: "image/png", bytes: Uint8Array.from(atob(image), (c) => c.charCodeAt(0)) }] : [];
  await insertMail(env, contact, "system", msg, files, "sys." + Date.now(), new Date());
}

async function downloadMedia(env, id) {
  if (!env.WA_TOKEN) throw new Error("אין טוקן");
  const meta = await (await fetch(`${GRAPH}/${id}`, { headers: { authorization: "Bearer " + env.WA_TOKEN } })).json();
  if (!meta.url) throw new Error(meta.error?.message || "no url");
  const r = await fetch(meta.url, { headers: { authorization: "Bearer " + env.WA_TOKEN, "user-agent": "wa-bridge/1.0" } });
  if (!r.ok) throw new Error("download " + r.status);
  return { bytes: new Uint8Array(await r.arrayBuffer()), mime: meta.mime_type || r.headers.get("content-type") || "application/octet-stream" };
}

// ---------- יוצא: מייל → וואטסאפ ----------
async function processReplies(env, onlyId) {
  const token = await googleToken(env);
  const re = plusRe(env);
  // onlyId: השרת בגוגל זיהה מייל יוצא חדש ומבקש לטפל בו מיד (בלי לחכות ל-cron)
  const { messages = [] } = onlyId ? { messages: [{ id: onlyId }] } : await gmail(token, "messages?q=" + encodeURIComponent("in:sent newer_than:2d") + "&maxResults=15");
  for (const { id } of messages) {
    if (await env.AGENT_KV.get("wa:out:" + id)) continue;
    const msg = await gmail(token, `messages/${id}?format=full`);
    const mt = (header(msg, "To") || "").match(re);
    if (!mt) {
      await env.AGENT_KV.put("wa:out:" + id, "skip", { expirationTtl: 3 * 86400 });
      continue;
    }
    const waId = mt[1];
    const text = stripQuoted(extractText(msg.payload)).trim();
    await env.AGENT_KV.put("wa:out:" + id, "done", { expirationTtl: 3 * 86400 });
    await archiveSelfCopy(env, token, msg);
    const media = newMedia(msg.payload);
    if (!text && !media.length) continue;
    await showInContactThread(env, token, waId, msg, text || `📎 ${media.length === 1 ? "קובץ" : media.length + " קבצים"}`).catch((e) => logErr(env, "show-sent", e));
    if (!(await env.AGENT_KV.get("wa:send_enabled"))) {
      await notifySelf(env, waId, "⚠️ התשובה לא נשלחה — שליחה בוואטסאפ עדיין לא הופעלה בגשר.\n\n" + text);
      continue;
    }
    if (media.length) {
      // תמונות וקבצים: השרת בגוגל מוריד אותם מהמייל ושולח. הטקסט נשלח ככיתוב של הקובץ הראשון
      const ls = JSON.parse((await env.AGENT_KV.get("wa:link_state")) || "null");
      if (ls && (ls.kind === "connected" || ls.kind === "pair")) {
        const ob = outbox(env);
        for (let i = 0; i < media.length; i++)
          await ob.add({ id: i ? `${id}m${i}` : id, chat: waId, media: { msg: id, ...media[i] }, caption: i ? "" : text.slice(0, 1000), at: Date.now() });
        continue;
      }
    }
    if (!text) continue;
    const r = await sendWhatsApp(env, waId, text, id);
    if (!r.ok)
      await notifySelf(
        env,
        waId,
        (r.code === 131047
          ? "⚠️ לא נשלח: עברו יותר מ-24 שעות מההודעה האחרונה של איש הקשר. וואטסאפ מאפשר לענות בחופשיות רק בתוך 24 שעות."
          : "⚠️ השליחה בוואטסאפ נכשלה: " + r.error) + "\n\n" + text
      );
  }
}

// מה שנשלח מהמייל מופיע גם בשרשור של איש הקשר — כדי לראות את כל השיחה במקום אחד
async function showInContactThread(env, token, waId, msg, text) {
  const contact = await getContact(env, waId, "");
  if (!contact.threadId) {
    // איש קשר חדש: השרשור של המייל ששלחת הופך לשרשור של איש הקשר, והתשובות שלו ייכנסו אליו
    contact.threadId = msg.threadId;
    await env.AGENT_KV.put("wa:contact:" + waId, JSON.stringify(contact));
    const labelId = await labelIdFor(env, token);
    await gmail(token, `threads/${msg.threadId}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: [labelId] }) }).catch(() => {});
    return;
  }
  if (contact.threadId === msg.threadId) return; // ענית בתוך השרשור — כבר מופיע שם
  await insertMailRaw(env, waId, "📤 " + text);
}

async function sendWhatsApp(env, waId, text, outId) {
  // מצב מכשיר מקושר: מכניסים לתור, והשרת בגוגל אוסף ושולח
  const ls = JSON.parse((await env.AGENT_KV.get("wa:link_state")) || "null");
  if (ls && (ls.kind === "connected" || ls.kind === "pair")) {
    const oid = outId || crypto.randomUUID();
    await outbox(env).add({ id: oid, chat: waId, text: text.slice(0, 4000), at: Date.now() });
    return { ok: true, queued: true };
  }
  if (!env.WA_TOKEN || !env.WA_PHONE_ID) return { ok: false, error: "חסר טוקן או מזהה מספר" };
  const r = await fetch(`${GRAPH}/${env.WA_PHONE_ID}/messages`, {
    method: "POST",
    headers: { authorization: "Bearer " + env.WA_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: waId, type: "text", text: { body: text.slice(0, 4000) } }),
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok && j.messages) return { ok: true };
  return { ok: false, code: j.error?.code, error: j.error?.error_data?.details || j.error?.message || "HTTP " + r.status };
}

async function archiveSelfCopy(env, token, msg) {
  const labelId = await labelIdFor(env, token);
  const mid = header(msg, "Message-ID");
  if (!mid) return;
  const { messages = [] } = await gmail(token, "messages?q=" + encodeURIComponent(`rfc822msgid:${mid} in:inbox`));
  for (const { id } of messages)
    await gmail(token, `messages/${id}/modify`, { method: "POST", body: JSON.stringify({ removeLabelIds: ["INBOX", "UNREAD"], addLabelIds: [labelId] }) });
  await gmail(token, `messages/${msg.id}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: [labelId] }) });
}

async function notifySelf(env, waId, text) {
  const contact = await getContact(env, waId, "");
  await insertMail(env, contact, waId, text, [], "note." + Date.now(), new Date());
}

// ---------- עזר ----------
async function validSig(secret, raw, sig) {
  if (!sig) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  const hex = "sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex.length === sig.length && hex === sig;
}

let _tok = null;
export async function googleToken(env) {
  if (_tok && _tok.exp > Date.now() + 60000) return _tok.value;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: (await env.AGENT_KV.get("google_refresh_token")) || env.GOOGLE_REFRESH_TOKEN, grant_type: "refresh_token" }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("Google token failed");
  _tok = { value: j.access_token, exp: Date.now() + (j.expires_in || 3000) * 1000 };
  return j.access_token;
}
export async function gmail(token, path, opts = {}) {
  const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/" + path, {
    ...opts,
    headers: { authorization: "Bearer " + token, "content-type": "application/json", ...(opts.headers || {}) },
  });
  if (!r.ok) throw new Error(`Gmail ${path.split("?")[0]} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? {} : r.json();
}
// ---------- אישורי קריאה: ✓ נשלח / ✓✓ נמסר / 🔵 נקרא — כתווית על התשובה ששלחת מהמייל ----------
const STATUS_LABELS = { sent: "וואטסאפ/✓ נשלח", delivered: "וואטסאפ/✓✓ נמסר", read: "וואטסאפ/🔵 נקרא" };
const STATUS_COLORS = { sent: "#999999", delivered: "#4a86e8", read: "#16a766" };
let statusLabelCache = null;
async function statusLabelIds(token) {
  if (statusLabelCache) return statusLabelCache;
  const { labels = [] } = await gmail(token, "labels");
  const out = {};
  for (const [k, name] of Object.entries(STATUS_LABELS)) {
    let id = labels.find((l) => l.name === name)?.id;
    if (!id) id = (await gmail(token, "labels", { method: "POST", body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show", color: { backgroundColor: STATUS_COLORS[k], textColor: "#ffffff" } }) })).id;
    out[k] = id;
  }
  return (statusLabelCache = out);
}
async function markStatus(env, msgId, status) {
  const token = await googleToken(env);
  const ids = await statusLabelIds(token);
  const all = Object.values(ids);
  if (status === "sent") {
    // ההודעה החדשה בשיחה: מורידים את הסטטוס מהתשובות הקודמות באותה שיחה, כדי שיוצג רק המצב של האחרונה
    const m = await gmail(token, `messages/${msgId}?format=minimal`);
    await gmail(token, `threads/${m.threadId}/modify`, { method: "POST", body: JSON.stringify({ removeLabelIds: all }) }).catch(() => {});
  }
  await gmail(token, `messages/${msgId}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: [ids[status]], removeLabelIds: all.filter((x) => x !== ids[status]) }) });
}

// תווית נוספת: "וואטסאפ/קבוצות" לשיחות קבוצה
export async function extraLabel(env, token, name, color) {
  const k = "wa:lbl:" + name;
  const c = await env.AGENT_KV.get(k);
  if (c) return c;
  const { labels = [] } = await gmail(token, "labels");
  let id = labels.find((l) => l.name === name)?.id;
  if (!id) id = (await gmail(token, "labels", { method: "POST", body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show", color: { backgroundColor: color || "#16a766", textColor: "#ffffff" } }) })).id;
  await env.AGENT_KV.put(k, id);
  return id;
}
export const GROUP_LABEL = "וואטסאפ/קבוצות";

export async function labelIdFor(env, token) {
  const c = await env.AGENT_KV.get("wa:label");
  if (c) return c;
  const { labels = [] } = await gmail(token, "labels");
  let id = labels.find((l) => l.name === LABEL)?.id;
  if (!id) id = (await gmail(token, "labels", { method: "POST", body: JSON.stringify({ name: LABEL, labelListVisibility: "labelShow", messageListVisibility: "show", color: { backgroundColor: "#16a766", textColor: "#ffffff" } }) })).id;
  await env.AGENT_KV.put("wa:label", id);
  return id;
}
function header(msg, name) {
  return (msg.payload?.headers || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;
}
// קבצים חדשים במייל ששלחת: קבצים מצורפים, ותמונות שהודבקו בגוף ההודעה (לא תמונות מתוך הציטוט של הודעה קודמת)
function newMedia(payload) {
  const parts = [];
  const walk = (p) => { if (!p) return; parts.push(p); for (const q of p.parts || []) walk(q); };
  walk(payload);
  const htmlPart = parts.find((p) => p.mimeType === "text/html" && p.body?.data);
  const html = htmlPart ? new TextDecoder().decode(unb64url(htmlPart.body.data)) : "";
  const fresh = html.split(/class="gmail_quote/)[0];
  const out = [];
  for (const p of parts) {
    if (!p.body?.attachmentId || !p.filename) continue;
    const h = Object.fromEntries((p.headers || []).map((x) => [x.name.toLowerCase(), x.value]));
    const cid = (h["content-id"] || "").replace(/[<>]/g, "");
    const inline = /^inline/i.test(h["content-disposition"] || "") || (cid && html.includes("cid:" + cid));
    if (inline && !(cid && fresh.includes("cid:" + cid))) continue; // תמונה מתוך הציטוט — כבר נשלחה בעבר
    out.push({ att: p.body.attachmentId, mime: p.mimeType || "application/octet-stream", name: p.filename, size: p.body.size || 0 });
  }
  return out.slice(0, 10);
}

function extractText(p) {
  if (!p) return "";
  if (p.mimeType === "text/plain" && p.body?.data) return new TextDecoder().decode(unb64url(p.body.data));
  for (const part of p.parts || []) {
    const t = extractText(part);
    if (t) return t;
  }
  if (p.mimeType === "text/html" && p.body?.data)
    return new TextDecoder().decode(unb64url(p.body.data)).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ");
  return "";
}
function stripQuoted(t) {
  const out = [];
  for (const line of t.replace(/\r/g, "").split("\n")) {
    const s = line.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
    // שורת הציטוט של ג'ימייל ("בתאריך ... מאת ...", "On ... wrote:") — מכאן והלאה זה ציטוט
    if (/^On .+wrote:?$/.test(s) || /^On .+, .+ at .+/.test(s) || /^בתאריך .+(מאת|כתב)/.test(s) || /כתב\/?ה?:$/.test(s) || /^-----Original Message/.test(s) || /^—$/.test(s)) break;
    if (/^>/.test(s)) continue;
    if (/^\[image: [^\]]*\]$/.test(s)) continue; // תמונה מוטבעת — הטקסט שלה לא נשלח
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}
function unb64url(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
export function b64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
export const b64url = (bytes) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const wrap = (s) => s.replace(/.{76}/g, "$&\r\n");
export const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(new TextEncoder().encode(s))}?=`);
function ext(mime) {
  return { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "video/mp4": "mp4", "application/pdf": "pdf" }[(mime || "").split(";")[0]] || "bin";
}
function ilTime(d) {
  return d.toLocaleString("he-IL", { timeZone: "Asia/Jerusalem", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}
const json = (o) => new Response(JSON.stringify(o, null, 2), { headers: { "content-type": "application/json; charset=utf-8" } });
async function log(env, line) {
  const a = JSON.parse((await env.AGENT_KV.get("wa:log")) || "[]");
  a.unshift(`${ilTime(new Date())} ${line}`);
  await env.AGENT_KV.put("wa:log", JSON.stringify(a.slice(0, 100)));
}
async function logErr(env, where, e) {
  const a = JSON.parse((await env.AGENT_KV.get("wa:errors")) || "[]");
  a.unshift({ at: new Date().toISOString(), where, err: String(e?.stack || e).slice(0, 500) });
  await env.AGENT_KV.put("wa:errors", JSON.stringify(a.slice(0, 30)));
}

// ---------- אישור הרשאות גוגל (ג'ימייל + דרייב) — פעם אחת: /oauth/start?key=ADMIN_KEY ----------
const SCOPES = ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/drive.file"];
const redirectUri = (url) => `${url.origin}/oauth/callback`;
async function oauthStart(env, url) {
  const state = crypto.randomUUID();
  await env.AGENT_KV.put("oauth_state:" + state, "1", { expirationTtl: 1800 });
  const q = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(url), response_type: "code", scope: SCOPES.join(" "), access_type: "offline", prompt: "consent", state });
  return Response.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + q, 302);
}
async function oauthCallback(req, env, url) {
  const page = (msg) => new Response(`<!doctype html><meta charset=utf-8><body dir=rtl style="font-family:sans-serif;padding:40px;font-size:20px">${msg}</body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
  const state = url.searchParams.get("state");
  const kind = state && (await env.AGENT_KV.get("oauth_state:" + state));
  if (!kind) return page("הקישור פג תוקף. בקש קישור חדש.");
  await env.AGENT_KV.delete("oauth_state:" + state);
  if (url.searchParams.get("error")) return page("האישור בוטל: " + url.searchParams.get("error"));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: url.searchParams.get("code"), client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri(url), grant_type: "authorization_code" }),
  });
  const j = await r.json();
  if (!j.refresh_token) return page("משהו לא הצליח: " + (j.error_description || j.error || "אין מפתח"));
  await env.AGENT_KV.put("google_refresh_token", j.refresh_token);
  await env.AGENT_KV.put("google_scopes", j.scope || "");
  _tok = null;
  return page("✅ ההרשאה נשמרה. אפשר לסגור את החלון.<br><small>" + (j.scope || "").split(" ").map((s) => s.split("/").pop()).join(", ") + "</small>");
}

// גוף מייל בעברית: חלק טקסט + חלק HTML מימין לשמאל (multipart/alternative)
export function bodyPart(text) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const btns = [];
  text = text.replace(/\[\[BTN\|([^|\]]+)\|([^\]]+)\]\]/g, (_, label, url) => { btns.push({ label, url }); return `@@BTN${btns.length - 1}@@`; });
  const plain = text.replace(/@@BTN(\d+)@@/g, (_, i) => `${btns[i].label}: ${btns[i].url}`);
  const html =
    '<div dir="rtl" style="direction:rtl;text-align:right;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6">' +
    esc(text)
      .replace(/(https?:\/\/[^\s<)]+|(?<![\w/])t\.me\/[^\s<)]+)/g, (u) => `<a href="${u.startsWith("http") ? u : "https://" + u}" dir="ltr">${u}</a>`)
      .replace(/━+/g, '<hr style="border:none;border-top:1px solid #ccc">')
      .replace(/\n/g, "<br>")
      .replace(/@@BTN(\d+)@@/g, (_, i) => `<a href="${btns[i].url}" style="display:inline-block;background:#1a73e8;color:#fff;text-decoration:none;padding:8px 18px;border-radius:6px;margin:4px 0;font-weight:bold">${esc(btns[i].label)}</a>`) +
    "</div>";
  const alt = "alt" + Math.random().toString(36).slice(2);
  const enc = (s) => wrap(b64(new TextEncoder().encode(s)));
  return (
    `Content-Type: multipart/alternative; boundary="${alt}"\r\n\r\n` +
    `--${alt}\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${enc(plain)}\r\n` +
    `--${alt}\r\nContent-Type: text/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${enc(html)}\r\n` +
    `--${alt}--`
  );
}
