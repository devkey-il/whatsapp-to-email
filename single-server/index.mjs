// whatsapp-to-email — וואטסאפ ↔ ג'ימייל, על שרת אחד.
// הפעלה: npm start  (קורא את ההגדרות מקובץ .env)
import { start, status } from "./whatsapp.mjs";
import { pollSent, purgeDrive } from "./mail.mjs";
import { googleToken, myEmail } from "./google.mjs";
import { flush } from "./store.mjs";

const POLL_SEC = Math.max(5, Number(process.env.POLL_SECONDS || 10));

try {
  await googleToken();
  console.log("Gmail account: " + (await myEmail()));
} catch (e) {
  console.error("Google connection failed: " + e.message + "\nCheck GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN in .env (npm run get-token).");
  process.exit(1);
}

await start();
setInterval(pollSent, POLL_SEC * 1000);
setTimeout(purgeDrive, 5 * 60_000);
setInterval(purgeDrive, 24 * 3600_000);
setInterval(() => {
  const t = new Date().toISOString().slice(11, 16);
  console.log(`[${t}] connected: ${status.connected}, received: ${status.received}, sent: ${status.sent}${status.lastError ? ", last error: " + status.lastError : ""}`);
}, 30 * 60_000);

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { flush(); process.exit(0); });
