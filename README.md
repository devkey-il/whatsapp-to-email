# WhatsApp to Email

A two-way bridge between WhatsApp and Gmail.
Every WhatsApp contact and group gets its own Gmail thread, and replying to an email sends the reply on WhatsApp.

**Current version: 1.0.0**

---

## Features

- **One thread per chat**: Each contact and each group has a permanent Gmail thread, with a WhatsApp label and a sub-label for groups.
- **Both sides of the conversation**: Messages you send from the phone itself also appear in the thread.
- **Media**:
  - Images, voice messages and stickers are attached to the email.
  - Videos and documents are uploaded to Google Drive, with a button in the email to open them. Files are deleted from Drive after 15 days (configurable).
- **Voice transcription**: Voice messages are transcribed (Cloudflare edition only).
- **Special messages**: Business messages (menus and buttons), locations, contacts, polls and calls are recorded in the email. View-once items produce a notice that they can only be opened on the phone.
- **Reply by email**: Replies are sent on WhatsApp, including images and files. To message a new number, send an email to your address with `+wa` and the phone number (for example `you+wa9725XXXXXXXX@gmail.com`).
- **Delivery status**: Your replies are labeled as sent, delivered or read.
- **Missed calls**: Every call is logged by email, with an optional automatic reply to missed callers.
- **Duplicate protection**: No message is delivered twice, and old messages are not imported on first run.

---

## Editions

The repository contains two ways to run the bridge. Choose one.

| Folder | Edition | Runs on |
|---|---|---|
| `single-server/` | **Single server** (recommended): everything in one Node.js program, with an optional filtered-internet mode | One small server or computer |
| `cloudflare-worker/` + `google-server/` | **Cloudflare edition**: adds voice transcription and optional support for the official Meta WhatsApp Cloud API | Cloudflare Workers + a small Linux server |

In both editions, WhatsApp is connected as a **linked device** (like WhatsApp Web), using the open-source [Baileys](https://github.com/WhiskeySockets/Baileys) library.

---

## Option A: Single Server

### Requirements
- Node.js 20.6 or later.
- `ffmpeg` (optional, for image conversion).
- A Google account with access to Google Cloud Console.

### Setup
1. In Google Cloud Console, create a project and enable the **Gmail API** and the **Google Drive API**.
2. On the **OAuth consent screen**, choose **External** and add yourself as a **Test user**.
3. Under **Credentials**, create an **OAuth client ID** of type **Desktop app**.
4. In the `single-server` folder, run `npm install`.
5. Copy `.env.example` to `.env` and enter `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
6. Run `npm run get-token`, approve access, and copy the printed `GOOGLE_REFRESH_TOKEN` into `.env`.
7. Run `npm start` and link WhatsApp: on the phone, open **Settings > Linked devices > Link a device** and scan the QR code.

To run it automatically on Linux, use `whatsapp-to-email.service.example` as a systemd service.

### Filtered mode

Set `FILTERED_MODE=1` for users who are behind a filtered internet connection or have no access to the server console:
- The QR code (or pairing code) is sent once by email as an image. If it expires, a single email says so.
- If the WhatsApp connection is down for 10 minutes, an alert is sent by email, followed by another email when it reconnects.

Linking can use a QR code or a code entered on the phone (`PAIR_METHOD=qr` or `code`). The other method can be requested at any time by email command.

### Email commands

Send an email to your address with `+wabridge` (for example `you+wabridge@gmail.com`), or reply to any bridge email with one word:

| Command | Action |
|---|---|
| `status` | Shows whether the bridge is connected and recent activity |
| `reconnect` | Disconnects and reconnects without relinking |
| `qr` / `code` | Relinks using a QR code or a pairing code |
| `unlink` | Unlinks the bridge from WhatsApp |
| `help` | Lists the commands |

Each command also has a Hebrew equivalent.

Commands are accepted only from emails sent by the account itself, so other people cannot control the bridge.

---

## Option B: Cloudflare Edition

### How it works
- **`cloudflare-worker/`** (Cloudflare Workers): Inserts messages into Gmail, transcribes voice messages with Workers AI (Whisper), picks up email replies, tracks delivery status, receives the Meta webhook, and runs a send queue. It uses KV for contacts and threads, a Durable Object as a duplicate-free send queue, and a cron trigger every 5 minutes.
- **`google-server/`** (a small Linux server, such as a Google Cloud `e2-micro`): The WhatsApp linked device. It receives and sends messages and uploads media to Google Drive. It never stores the permanent Google token; it requests short-lived access from the Worker.

### Setup

**Google Cloud**
1. Create a project and enable the **Gmail API** and the **Google Drive API**.
2. On the **OAuth consent screen**, choose **External** and add yourself as a **Test user**.
3. Under **Credentials**, create an **OAuth client ID** of type **Web application**, with the redirect URI `https://<worker address>/oauth/callback`.

**Cloudflare**
1. In the `cloudflare-worker` folder, run `npm install` and `npx wrangler login`.
2. Copy `wrangler.toml.example` to `wrangler.toml` and fill in `name` and `account_id`.
3. Run `npx wrangler kv namespace create AGENT_KV` and copy the `id` into `wrangler.toml`.
4. Set each secret from `.dev.vars.example` with `npx wrangler secret put <NAME>`.
5. Run `npx wrangler deploy`.
6. Open `https://<worker>/oauth/start?key=<ADMIN_KEY>` and approve Google access.

**WhatsApp connection, method 1: linked device**
1. Create an `e2-micro` VM in an eligible US region (for example `us-central1`) with a standard disk of up to 30 GB.
2. Copy the `google-server` folder to the VM, fill in `.env`, and run `sudo ./install.sh`.
3. Open `https://<worker>/pair-request?key=<ADMIN_KEY>`. A linking email arrives; link the device from the phone under **Settings > Linked devices**.

**WhatsApp connection, method 2: Meta WhatsApp Cloud API (optional, untested)**
1. At developers.facebook.com, create an app of type **Business** and add the **WhatsApp** product.
2. Add a phone number and verify it by SMS or voice call. The number cannot be active in the regular WhatsApp app at the same time.
3. On the **API Setup** screen, copy the **Phone Number ID** and the **WhatsApp Business Account ID**.
4. Under **Business Settings > System users**, generate a permanent token with `whatsapp_business_messaging` and `whatsapp_business_management`.
5. Under **Configuration > Webhook**, set the callback URL to `https://<worker>/webhook`, set the verify token to the value of `WA_VERIFY_TOKEN`, and subscribe to the `messages` field.
6. Copy the **App Secret** from **App settings > Basic**.
7. Meta requires business verification to lift the initial sending limits and display a business name.

**Enable sending and test**
- Enable sending: `https://<worker>/send-on?key=<ADMIN_KEY>`
- Test: `https://<worker>/test?key=<ADMIN_KEY>` inserts a test message from "Example Contact" into the mailbox.

---

## Permissions

| Service | Permissions | Purpose |
|---|---|---|
| Google | `gmail.modify` | Reads the emails you send, inserts messages, and manages labels |
| Google | `drive.file` | Accesses only the files uploaded by the bridge |
| Meta (method 2 only) | `whatsapp_business_messaging`, `whatsapp_business_management` | Sends and receives messages through the Cloud API |
| Cloudflare (Option B) | Workers, KV, Durable Objects, Workers AI | All available on the free plan |

---

## Cost

- **Cloudflare**: Free. The most relevant limit is 1,000 KV writes per day, so the code writes to KV only when something changes. Workers AI includes a free daily allowance that is sufficient for personal use.
- **Server**: A Google Cloud `e2-micro` instance in an eligible US region is covered by the free tier. Files are uploaded directly to Drive, and that traffic is not billed. An internal cap of 500 MB per month applies to other outgoing traffic.
- **Meta (method 2 only)**: Replies within the 24-hour customer service window are free under current pricing. Business-initiated template messages outside the window are charged. Check Meta's current pricing before use.

---

## Limitations

- **Account risk**: Baileys is an unofficial library, and WhatsApp may block numbers that use it. Using a secondary number is recommended.
- **Phone connectivity**: The main phone must connect to the internet from time to time, or WhatsApp disconnects the linked device.
- **24-hour window (Meta method only)**: Free-form replies are allowed only within 24 hours of the contact's last message. After that, WhatsApp rejects the message (error 131047) and a notice is added to the thread. The linked-device method has no such window.
- **View-once items** are not transferred; only a notice is delivered.
- **File sizes**: Transcription applies to voice messages up to 4 MB. Email attachments are limited to 15 MB; larger files remain in Drive.
- **Reply speed (Option B)**: If the server is unavailable, email replies are picked up by the 5-minute cron check instead of within seconds.
- **Voice transcription** is available only in the Cloudflare edition, since it relies on Workers AI.
- **Interface language**: Gmail labels, system notices and email commands are in Hebrew. The single-server edition allows custom label names in `.env`.

---

## Testing Status

| Component | Status |
|---|---|
| Linked-device bridge (Option B) | In daily use: receiving, threads, groups, messages sent from the phone, Drive uploads, transcription, text and image replies, delivery status and call logging |
| Cloudflare Worker (this copy) | Builds successfully in a dry-run deployment |
| Google server (this copy) | Starts and returns a valid status |
| Single server | Tested in simulation against Gmail, and with a real WhatsApp connection up to the linking step |
| Meta Cloud API method | Not tested. The code exists, but it has never been run in production |
| Fresh installation in a new account | Not yet tested end to end |

---

## Security

- `.env`, `.dev.vars`, `wrangler.toml`, the WhatsApp login folders (`auth/`, `data/`) and state files are excluded from Git by `.gitignore`.
- The WhatsApp login folder grants full access to the linked WhatsApp account. Treat it like a password.
- Admin addresses require `ADMIN_KEY`, the link between the server and the Worker requires `LINK_KEY`, and Meta webhook requests are verified with `WA_APP_SECRET`.

---

## Project Files

| Path | Purpose |
|---|---|
| `single-server/index.mjs` | Entry point and scheduler |
| `single-server/whatsapp.mjs` | WhatsApp connection, linking, receiving and sending |
| `single-server/mail.mjs` | Gmail threads, replies, delivery status, commands and Drive cleanup |
| `single-server/google.mjs` | Gmail and Google Drive access |
| `single-server/store.mjs` | Local state and traffic usage |
| `single-server/get-token.mjs` | One-time helper for obtaining Google authorization |
| `cloudflare-worker/src/index.js` | Worker: Gmail delivery, transcription, replies, webhook and admin addresses |
| `cloudflare-worker/src/outbox.js` | Durable Object send queue |
| `google-server/index.mjs` | Linked-device server for the Cloudflare edition |
| `google-server/google.mjs` | Drive uploads using short-lived access from the Worker |
| `google-server/install.sh` | Installer for a fresh Debian or Ubuntu server |
| `*.example` | Example configuration files with empty values |

---

## License

MIT License. See [LICENSE](LICENSE).

This project uses [Baileys](https://github.com/WhiskeySockets/Baileys) (MIT), [pino](https://github.com/pinojs/pino) (MIT) and [node-qrcode](https://github.com/soldair/node-qrcode) (MIT). It is not affiliated with or endorsed by WhatsApp or Meta.
