# WA Web — Multi-Session WhatsApp Web Dashboard
Web GUI for WhatsApp web service using whatsapp-web.js with multi sessions.
Tested on ubuntu 22 and 24.

## Deployment
Node.js v18.0.0 or higher, is required.

### 1. Install Netscape Portable Runtime (NSPR) library
```bash
sudo apt install -y \
  libatk-bridge2.0-0 \
  libatk1.0-0 \
  libdrm-dev \
  libxdamage1 \
  libxrandr2 \
  libgbm-dev \
  libasound2t64 \ // change to 'libasound2' for ubuntu 22 or below
  libpango-1.0-0 \
  libcairo2 \
  libnss3 \
  libxss1 \
  libxtst6 \
  libxshmfence-dev \
  fonts-liberation \
  libappindicator3-1 \
  xdg-utils
```

### 3. Download the latest release or clone the repository
```bash
wget "https://github.com/intu2513/wa-web/archive/refs/tags/v1.0.0.tar.gz"
tar -xvf wa-web-1.0.0.tar.gz
cd wa-web-1.0.0
```

### 4. Install dependencies
```bash
npm install
```

### 5. Set your own `.env`
```bash
# .env
USERNAME=youradmin
PASSWORD=$2b$10$...        # bcrypt hash — generate with: npm run hash-password -- 'your-password'
SESSION_SECRET=...          # generate with: openssl rand -hex 32
PORT=3009
TIMEZONE=Asia/Jakarta
LOG_PATH=/var/log/wa-notifier   # or leave unset to default to ./log
SECURE=true                     # only if serving over HTTPS (e.g. behind an Nginx reverse proxy)
```

### 6. Run the server
```bash
npm start
```

### 5. Open the dashboard
Default port is `3009`, you can change it in `.env`.
Go to `http://localhost:3009/dashboard`, sign in, and add/scan sessions as needed. Each session's card shows its API key (hidden by default — click 👁 to reveal).

### 6. API end point
`http:://localhost:3009/api/sessions/<session_id>/info` to get information about the WhatsApp session.
`http:://localhost:3009/api/sessions/<session_id>/send` to send the message.

### 7. Example API usage
Example send:
```bash
curl -X POST http://localhost:3009/api/sessions/3f9a1b2c/send \
  -H "Content-Type: application/json" \
  -H "x-api-key: THAT_SESSIONS_KEY" \
  -d '{"numbers": ["6281234567890"], "message": "Hello!"}'
```


## Running with PM2
### 1. Install PM2 and project dependencies
```bash
npm install -g pm2
npm install
```

### 2. Start it
This project includes `ecosystem.config.js`, already set up for this app specifically:
```bash
pm2 start ecosystem.config.js
```
 
**Two things in that config matter and shouldn't be changed:**
- `instances: 1` / `exec_mode: 'fork'` — do **not** run this in pm2 cluster mode (`-i max` or similar). Each session already manages its own headless Chromium process internally, and the app has its own single-instance lock (`.wa-notifier.lock`) specifically to stop duplicate/orphaned WhatsApp sessions — a second pm2 worker would just fail to start against that lock.
- `watch: false` — the app continuously writes to `config.json`, `sessions/**`, and its log file as part of normal operation. A watcher restarting on those changes is exactly what caused the "unrecognized session folder" issue from earlier — leave watch off for this app.

### 3. Manage it
```bash
pm2 status                 # check it's running
pm2 logs wa-notifier        # pm2's own stdout/stderr capture (separate from the app's log file/dashboard)
pm2 restart wa-notifier
pm2 stop wa-notifier
pm2 delete wa-notifier
```
 
### 4. Start on boot (optional)
```bash
pm2 save                    # snapshot the current process list
pm2 startup                 # prints an OS-specific command to run once (sets up the boot script)
```
 
Note pm2's own `pm2 logs` output is separate from the app's own log file (`LOG_PATH`) that powers the `/logs` dashboard page — they capture different things (pm2: raw stdout/stderr including crash traces; the app log: structured `info`/`warn`/`error` entries the app writes deliberately). Both are useful; `/logs` is the one meant for day-to-day monitoring.

## Notes on safety
- The dashboard cookie is `httpOnly` and expires after 8 hours of inactivity.
- If you put this behind a reverse proxy (e.g. Nginx) with HTTPS, change 'SECURE' variable in `.env` to 'true', so it's only sent over HTTPS.