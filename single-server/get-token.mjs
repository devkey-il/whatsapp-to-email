// עזר חד-פעמי: מקבל GOOGLE_REFRESH_TOKEN לחשבון הגוגל שלך.
// לפני ההרצה: למלא GOOGLE_CLIENT_ID ו-GOOGLE_CLIENT_SECRET בקובץ .env
// הרצה: npm run get-token  → לפתוח את הקישור שמודפס, לאשר, ולהעתיק את ה-refresh token שיודפס אל .env
import http from "node:http";

const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = process.env;
if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
  console.error("Fill GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env first.");
  process.exit(1);
}
const PORT = 8765;
const REDIRECT = `http://127.0.0.1:${PORT}/`;
const SCOPES = [
  // קריאת המיילים ששלחת (תשובות), הכנסת מיילים, תוויות וסימון — בלי מחיקה לצמיתות ובלי גישה להגדרות
  "https://www.googleapis.com/auth/gmail.modify",
  // רק קבצים שהמערכת עצמה מעלה לדרייב
  "https://www.googleapis.com/auth/drive.file",
].join(" ");

const url =
  "https://accounts.google.com/o/oauth2/v2/auth?" +
  new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, redirect_uri: REDIRECT, response_type: "code", scope: SCOPES, access_type: "offline", prompt: "consent" });
console.log("\nOpen this link in your browser and approve:\n\n" + url + "\n");

http
  .createServer(async (req, res) => {
    const code = new URL(req.url, REDIRECT).searchParams.get("code");
    if (!code) return res.end("no code");
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, redirect_uri: REDIRECT, grant_type: "authorization_code" }),
    });
    const j = await r.json();
    res.end(j.refresh_token ? "Done. You can close this tab." : "Error: " + JSON.stringify(j));
    console.log(j.refresh_token ? "\nGOOGLE_REFRESH_TOKEN=" + j.refresh_token + "\n\nCopy this line into .env" : "Error: " + JSON.stringify(j));
    process.exit(0);
  })
  .listen(PORT, "127.0.0.1");
