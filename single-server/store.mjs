// שמירת מצב בקובץ JSON (אנשי קשר ושרשורים, מיילים שכבר טופלו, אישורי קריאה, שימוש חודשי).
// נשמר ב-STATE_DIR (ברירת מחדל ./data). שם גם תיקיית ההתחברות לוואטסאפ (auth) — סודית!
import fs from "node:fs";
import path from "node:path";

export const DIR = path.resolve(process.env.STATE_DIR || "./data");
export const AUTH_DIR = path.join(DIR, "auth");
fs.mkdirSync(DIR, { recursive: true });
const FILE = path.join(DIR, "state.json");

const empty = () => ({
  contacts: {}, // קוד איש קשר → { name, threadId, lastMsgId }
  doneMail: [], // מזהי מיילים יוצאים שכבר טופלו
  sentOut: [], // מזהי מיילים שכבר נשלחו בוואטסאפ (הגנה מכפילויות)
  receipts: {}, // מזהה הודעת וואטסאפ שיצאה → { mail, level, at }
  usage: { month: "", bytes: 0 }, // תעבורה יוצאת החודש (קבצים ששלחת לוואטסאפ)
  primed: false,
});

export const store = (() => {
  try { return { ...empty(), ...JSON.parse(fs.readFileSync(FILE, "utf8")) }; } catch { return empty(); }
})();

let timer = null;
export function save() {
  clearTimeout(timer);
  timer = setTimeout(flush, 300);
}
export function flush() {
  clearTimeout(timer);
  store.doneMail = store.doneMail.slice(-3000);
  store.sentOut = store.sentOut.slice(-3000);
  for (const [k, v] of Object.entries(store.receipts)) if (Date.now() - v.at > 7 * 86400000) delete store.receipts[k];
  fs.writeFileSync(FILE + ".tmp", JSON.stringify(store));
  fs.renameSync(FILE + ".tmp", FILE);
}

export function contact(code) {
  return (store.contacts[code] ||= { name: "" });
}

// מכסת תעבורה יוצאת חודשית (בשרת החינמי של גוגל: 1GB בחודש ליעדים שאינם של גוגל)
export function addUsage(n) {
  const month = new Date().toISOString().slice(0, 7);
  if (store.usage.month !== month) store.usage = { month, bytes: 0 };
  store.usage.bytes += n;
  save();
}
export function usageLeft() {
  const month = new Date().toISOString().slice(0, 7);
  const used = store.usage.month === month ? store.usage.bytes : 0;
  return Number(process.env.OUTGOING_MB_PER_MONTH || 500) * 1024 * 1024 - used;
}
