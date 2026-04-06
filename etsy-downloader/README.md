# Etsy Draft Image Downloader

Downloads the **1st and 2nd images** from every draft listing in your Etsy shop,
converts them all to JPG, and packs them into a single zip file.

---

## Quick start (any computer)

### 1 — Install Node.js
Download from **https://nodejs.org** → choose the **LTS** version → install it.

### 2 — Clone the repo
```bash
git clone https://github.com/mimsiuke/GeminiWatermarkTool.git
cd GeminiWatermarkTool/etsy-downloader
```

### 3 — Install dependencies
```bash
npm install
npx puppeteer browsers install chrome
```

### 4 — Create your `.env` file
```bash
cp .env.example .env
```
Open `.env` and fill in your details:
```
ETSY_EMAIL=you@example.com
ETSY_PASSWORD=yourpassword
OPENAI_API_KEY=sk-...       # optional — only used as fallback
OUTPUT_DIR=./output          # optional
```
> `.env` is in `.gitignore` and will never be committed or shared.

### 5 — Run
```bash
node index.js
```

The zip file will be saved to `./output/etsy-drafts-<timestamp>.zip`

---

## How it works

| Step | What happens |
|------|-------------|
| Login | Puppeteer opens headless Chrome and logs into Etsy |
| Scrape | Goes to your draft listings page and collects all listing URLs |
| Download | Fetches image 1 & 2 from each draft (full resolution) |
| Convert | **sharp** converts every image to JPG at 92% quality |
| Fallback | If sharp fails, **GPT-4o** re-encodes the image as JPEG |
| Zip | All JPGs packed into one timestamped `.zip` file |

---

## Output

Files inside the zip are named:
```
listing-001_img1.jpg
listing-001_img2.jpg
listing-002_img1.jpg
listing-002_img2.jpg
...
```

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| Login fails / CAPTCHA | Change `headless: 'new'` to `headless: false` in `index.js` to see the browser and solve it manually |
| No listings found | Confirm you have drafts at `etsy.com/your/shops/me/tools/listings?state=draft` |
| sharp won't install | Run `npm rebuild sharp` |
| OpenAI fallback fails | Check your API key has GPT-4o access |

---

## Files

| File | Purpose |
|------|---------|
| `index.js` | Main script — run this |
| `package.json` | Node.js dependencies |
| `.env.example` | Credential template |
| `.env` | Your credentials (create from `.env.example`, never commit) |
| `.gitignore` | Keeps secrets & output out of git |
