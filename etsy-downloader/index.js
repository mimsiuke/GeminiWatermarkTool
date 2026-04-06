'use strict';

require('dotenv').config();

const puppeteer = require('puppeteer');
const sharp = require('sharp');
const archiver = require('archiver');
const axios = require('axios');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const OpenAI = require('openai').default;

// ── Config ────────────────────────────────────────────────────────────────────

const ETSY_EMAIL    = process.env.ETSY_EMAIL;
const ETSY_PASSWORD = process.env.ETSY_PASSWORD;
const OPENAI_KEY    = process.env.OPENAI_API_KEY;
const OUTPUT_DIR    = path.resolve(process.env.OUTPUT_DIR || './output');
const IMAGES_DIR    = path.join(OUTPUT_DIR, 'images');
const ZIP_PATH      = path.join(OUTPUT_DIR, `etsy-drafts-${Date.now()}.zip`);

if (!ETSY_EMAIL || !ETSY_PASSWORD) {
  console.error('ERROR: Set ETSY_EMAIL and ETSY_PASSWORD in your .env file.');
  process.exit(1);
}

const openai = OPENAI_KEY ? new OpenAI({ apiKey: OPENAI_KEY }) : null;

// ── Helpers ───────────────────────────────────────────────────────────────────

async function ensureDirs() {
  await fsp.mkdir(IMAGES_DIR, { recursive: true });
}

/**
 * Download a file from a URL and save it to dest.
 * Returns the local file path.
 */
async function downloadFile(url, dest) {
  const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 30_000 });
  await fsp.writeFile(dest, response.data);
  return dest;
}

/**
 * Convert any image file to JPG using sharp.
 * Returns the JPG file path on success, null on failure.
 */
async function convertToJpgWithSharp(inputPath, outputPath) {
  try {
    await sharp(inputPath).jpeg({ quality: 92 }).toFile(outputPath);
    return outputPath;
  } catch (err) {
    console.warn(`  [sharp] Could not convert ${path.basename(inputPath)}: ${err.message}`);
    return null;
  }
}

/**
 * Fallback: ask OpenAI to describe the image and return a white 1×1 JPEG
 * placeholder — real conversion is done by re-downloading via the API's
 * vision endpoint which returns base64 image data.
 *
 * This sends the raw image bytes to GPT-4o-mini with the instruction to
 * return the image re-encoded as JPEG in base64 (via a data-URI prompt).
 */
async function convertToJpgWithOpenAI(inputPath, outputPath) {
  if (!openai) {
    throw new Error('OPENAI_API_KEY not set — cannot use ChatGPT fallback.');
  }

  const imageBytes = await fsp.readFile(inputPath);
  const base64Input = imageBytes.toString('base64');
  // Detect mime type from extension so we pass the right data-URI
  const ext = path.extname(inputPath).toLowerCase().replace('.', '');
  const mimeMap = { png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };
  const mime = mimeMap[ext] || 'image/jpeg';

  console.log(`  [openai] Sending ${path.basename(inputPath)} to GPT-4o for conversion…`);

  const response = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'This image needs to be converted to JPEG format. ' +
                  'Please respond ONLY with the raw base64-encoded JPEG data (no markdown, no data-URI prefix, no extra text). ' +
                  'Re-encode the image shown below as a standard JPEG at 90% quality.',
          },
          {
            type: 'image_url',
            image_url: { url: `data:${mime};base64,${base64Input}` },
          },
        ],
      },
    ],
    max_tokens: 4096,
  });

  const b64 = response.choices[0]?.message?.content?.trim();
  if (!b64 || b64.length < 100) {
    throw new Error('OpenAI did not return valid base64 image data.');
  }

  // Strip any accidental data-URI prefix the model might have included
  const clean = b64.replace(/^data:image\/\w+;base64,/, '');
  await fsp.writeFile(outputPath, Buffer.from(clean, 'base64'));
  return outputPath;
}

/**
 * Try sharp first; fall back to OpenAI if that fails.
 * Returns the final JPG path.
 */
async function toJpg(inputPath, outputPath) {
  const result = await convertToJpgWithSharp(inputPath, outputPath);
  if (result) return result;

  console.log(`  Falling back to OpenAI for ${path.basename(inputPath)}…`);
  return convertToJpgWithOpenAI(inputPath, outputPath);
}

/**
 * Pack all files in a directory into a zip and resolve with the zip path.
 */
function zipDirectory(sourceDir, destZip) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(destZip);
    const archive = archiver('zip', { zlib: { level: 9 } });

    output.on('close', () => resolve(destZip));
    archive.on('error', reject);

    archive.pipe(output);
    archive.directory(sourceDir, false);
    archive.finalize();
  });
}

// ── Etsy scraping ─────────────────────────────────────────────────────────────

async function loginToEtsy(page) {
  console.log('Navigating to Etsy login…');
  await page.goto('https://www.etsy.com/signin', { waitUntil: 'networkidle2' });

  // Accept cookies if banner appears
  try {
    await page.waitForSelector('[data-gdpr-single-choice-accept]', { timeout: 5_000 });
    await page.click('[data-gdpr-single-choice-accept]');
    await page.waitForTimeout(1_000);
  } catch (_) { /* no cookie banner */ }

  // Fill in credentials
  await page.waitForSelector('#join_neu_email_field', { timeout: 15_000 });
  await page.type('#join_neu_email_field', ETSY_EMAIL, { delay: 60 });

  // Click "Continue"
  const continueBtn = await page.$('[name="submit_attempt"]');
  if (continueBtn) {
    await continueBtn.click();
    await page.waitForTimeout(1_500);
  }

  await page.waitForSelector('#join_neu_password_field', { timeout: 15_000 });
  await page.type('#join_neu_password_field', ETSY_PASSWORD, { delay: 60 });

  await page.keyboard.press('Enter');
  await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30_000 });

  // Confirm we are logged in
  const url = page.url();
  if (url.includes('/signin') || url.includes('/login')) {
    throw new Error('Login failed — check your credentials or solve the CAPTCHA manually.');
  }
  console.log('Logged in successfully.');
}

/**
 * Navigate to draft listings and return an array of listing page URLs.
 */
async function getDraftListingUrls(page) {
  console.log('Fetching draft listings…');

  await page.goto(
    'https://www.etsy.com/your/shops/me/tools/listings?state=draft',
    { waitUntil: 'networkidle2', timeout: 60_000 }
  );

  // Wait for listing cards to appear
  await page.waitForSelector('ul.wt-grid li', { timeout: 20_000 }).catch(() => {});

  // Collect all edit/listing links from the draft page
  const urls = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll('a[href*="/listing/"]'));
    const seen = new Set();
    return anchors
      .map(a => a.href)
      .filter(href => {
        if (seen.has(href)) return false;
        seen.add(href);
        return true;
      });
  });

  // Also try the shop manager edit links
  const editUrls = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll('a[href*="/your/shops/me/tools/listings/"]'));
    const seen = new Set();
    return anchors
      .map(a => a.href)
      .filter(href => {
        if (seen.has(href)) return false;
        seen.add(href);
        return true;
      });
  });

  const all = [...new Set([...urls, ...editUrls])].filter(
    u => !u.includes('state=') && !u.includes('?') || u.includes('/listing/')
  );

  console.log(`Found ${all.length} draft listing URL(s).`);
  return all;
}

/**
 * Given a listing edit or view page, return the first two image URLs.
 * Tries both the shop manager edit view and the public listing view.
 */
async function getListingImageUrls(page, listingUrl) {
  await page.goto(listingUrl, { waitUntil: 'networkidle2', timeout: 60_000 });

  // Shop manager edit page — images appear in a sortable photo list
  let imageUrls = await page.evaluate(() => {
    const imgs = Array.from(document.querySelectorAll(
      'ul[data-photos-list] img, ' +
      '.listing-photos img, ' +
      '[class*="photo"] img, ' +
      'img[src*="etsystatic"]'
    ));
    return [...new Set(
      imgs
        .map(img => img.src || img.dataset.src || '')
        .filter(src => src && src.includes('etsystatic'))
        .map(src => {
          // Get the highest-resolution variant by stripping size suffix
          // Etsy images: https://i.etsystatic.com/XXXXX/r/il/HASH/XXXXX/il_WWWXHHH.jpg
          // Use the 'fullxfull' variant for best quality
          return src.replace(/il_\d+xN|il_\d+x\d+/, 'il_fullxfull');
        })
    )].slice(0, 2);
  });

  // Fallback: look for og:image and twitter:image meta tags (public listing page)
  if (imageUrls.length === 0) {
    imageUrls = await page.evaluate(() => {
      const metas = Array.from(document.querySelectorAll('meta[property="og:image"], meta[name="twitter:image"]'));
      return metas.map(m => m.content).filter(Boolean).slice(0, 2);
    });
  }

  return imageUrls;
}

// ── Main ──────────────────────────────────────────────────────────────────────

(async () => {
  await ensureDirs();

  console.log('\n=== Etsy Draft Image Downloader ===\n');

  // Try to find a system Chrome/Chromium if puppeteer's own binary is missing
  const SYSTEM_CHROME_PATHS = [
    '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
    '/opt/pw-browsers/chromium/chrome-linux/chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  const executablePath = SYSTEM_CHROME_PATHS.find(p => {
    try { require('fs').accessSync(p, require('fs').constants.X_OK); return true; } catch { return false; }
  });

  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath,   // undefined = use puppeteer's bundled Chrome if available
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });

  let downloadedCount = 0;
  let failedCount = 0;

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
      'AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/124.0.0.0 Safari/537.36'
    );

    // Step 1: Login
    await loginToEtsy(page);

    // Step 2: Get draft listing URLs
    const listingUrls = await getDraftListingUrls(page);
    if (listingUrls.length === 0) {
      console.log('No draft listings found. Make sure your shop has drafts.');
      await browser.close();
      process.exit(0);
    }

    // Step 3: For each listing, download + convert the first two images
    for (let i = 0; i < listingUrls.length; i++) {
      const url = listingUrls[i];
      const listingLabel = `listing-${String(i + 1).padStart(3, '0')}`;
      console.log(`\n[${i + 1}/${listingUrls.length}] ${listingLabel}: ${url}`);

      let imageUrls;
      try {
        imageUrls = await getListingImageUrls(page, url);
      } catch (err) {
        console.error(`  Could not load listing page: ${err.message}`);
        failedCount++;
        continue;
      }

      if (imageUrls.length === 0) {
        console.warn('  No images found on this listing page — skipping.');
        continue;
      }

      for (let j = 0; j < imageUrls.length; j++) {
        const imgUrl = imageUrls[j];
        const imgLabel = `img${j + 1}`;
        const ext = path.extname(new URL(imgUrl).pathname).replace('.', '') || 'jpg';
        const rawName = `${listingLabel}_${imgLabel}_raw.${ext}`;
        const rawPath = path.join(IMAGES_DIR, rawName);
        const jpgName = `${listingLabel}_${imgLabel}.jpg`;
        const jpgPath = path.join(IMAGES_DIR, jpgName);

        try {
          console.log(`  Downloading ${imgLabel}: ${imgUrl.substring(0, 80)}…`);
          await downloadFile(imgUrl, rawPath);

          console.log(`  Converting to JPG → ${jpgName}`);
          await toJpg(rawPath, jpgPath);

          // Remove the raw file once converted
          await fsp.unlink(rawPath).catch(() => {});
          downloadedCount++;
          console.log(`  ✓ Saved ${jpgName}`);
        } catch (err) {
          console.error(`  ✗ Failed to process ${imgLabel}: ${err.message}`);
          failedCount++;
        }
      }
    }

    console.log(`\nDownloaded: ${downloadedCount} image(s), Failed: ${failedCount}`);

    // Step 4: Zip everything
    if (downloadedCount > 0) {
      console.log(`\nCreating zip archive…`);
      await zipDirectory(IMAGES_DIR, ZIP_PATH);
      console.log(`\n=== Done! ===`);
      console.log(`Zip saved to: ${ZIP_PATH}`);
    } else {
      console.log('\nNo images to zip.');
    }
  } finally {
    await browser.close();
  }
})();
