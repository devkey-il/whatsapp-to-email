// תור שליחה לוואטסאפ — Durable Object: עקבי לחלוטין (בלי העיכובים של KV),
// כך שכל הודעה נמסרת לשרת בגוגל לשליחה פעם אחת בלבד.
import { DurableObject } from "cloudflare:workers";

export class Outbox extends DurableObject {
  async add(item) {
    // אותה הודעה (אותו מזהה מייל) לא נכנסת לתור פעמיים — גם אם התבקשה כמה פעמים
    if (await this.ctx.storage.get("seen:" + item.id)) return false;
    await this.ctx.storage.put({ ["seen:" + item.id]: Date.now(), ["q:" + item.id]: item });
    return true;
  }
  async claim() {
    // מוסר לשרת בגוגל רק מה שמוכן, ומוציא מהתור מיד — בקשה נוספת לא תקבל אותו שוב
    const now = Date.now();
    const q = await this.ctx.storage.list({ prefix: "q:" });
    const out = [];
    for (const [k, item] of q) {
      if (item.notBefore && now < item.notBefore) continue;
      out.push(item);
      await this.ctx.storage.delete(k);
      await this.ctx.storage.put("seen:" + item.id, { t: now, chat: item.chat, text: (item.text || "📎").slice(0, 500) });
    }
    await this.cleanup();
    return out;
  }
  async info(id) {
    const v = await this.ctx.storage.get("seen:" + id);
    return v && typeof v === "object" ? v : null;
  }
  async cleanup() {
    const last = (await this.ctx.storage.get("lastClean")) || 0;
    if (Date.now() - last < 6 * 3600_000) return;
    await this.ctx.storage.put("lastClean", Date.now());
    const old = Date.now() - 7 * 86400_000;
    const seen = await this.ctx.storage.list({ prefix: "seen:" });
    const del = [...seen].filter(([, v]) => (typeof v === "object" ? v.t : v) < old).map(([k]) => k);
    for (let i = 0; i < del.length; i += 128) await this.ctx.storage.delete(del.slice(i, i + 128));
  }
}
export const outbox = (env) => env.OUTBOX.get(env.OUTBOX.idFromName("main"));
