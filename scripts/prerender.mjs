// Build step: renders each page in a real (headless) browser so support.js's
// client-side {{ }} / sc-if / sc-for templating has already run, then injects
// that rendered content into a <noscript> block alongside the UNTOUCHED
// original <x-dc> template. Browsers with JS enabled never render <noscript>
// content, so real visitors get the exact same live app as today - this only
// exists so anything that reads the HTML without executing JS (crawlers,
// agents, link unfurlers) sees the real content instead of raw placeholders.
//
// Important: do NOT bake the post-hydration DOM in as the page itself. The
// runtime's mount step does `document.querySelector("x-dc").replaceWith(...)`
// - it expects to find <x-dc> on every fresh load. Ship the post-mount DOM as
// the "source" and that replaceWith() finds nothing on the next load and
// silently fails, freezing the splash screen forever for real users.
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");

const PAGES = [
  "index.html",
  "Book-Me.html",
  "Campaigns-Coming-Soon.html",
  "Essay-AI-Coursework.html",
  "Essay-Are-We-Alone.html",
  "Essay-Atlanta-Art.html",
  "Essay-Drugs-Creativity.html",
  "Essay-Instagram-Guide.html",
  "Essay-Kudzu.html",
  "Gallery.html",
  "Kowalski.html",
  "LinkedOut.html",
  "Resume.html",
  "Underground-Journal.html",
  "Verde-House.html",
  "Writing.html",
];

// Everything else the live site needs that isn't one of the templated
// pages above - copied into dist/ as-is.
const COPY_ASSETS = [
  "support.js",
  "image-slot.js",
  "public",
  ".image-slots.state.json",
  ".thumbnail",
  "robots.txt",
  "sitemap.xml",
  "llms.txt",
  "resume.pdf",
  "googleae210a9055dd9af9.html",
  // Not "uploads" - dev-only upload staging for the design tool, never
  // referenced by any live page, and not worth publishing.
  "favicon.ico",
  "favicon-16x16.png",
  "favicon-32x32.png",
  "apple-touch-icon.png",
  "icon-192.png",
  "icon-512.png",
];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function startServer(rootDir) {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(req.url.split("?")[0]);
    const filePath = path.join(rootDir, urlPath === "/" ? "/index.html" : urlPath);
    if (!filePath.startsWith(rootDir)) {
      res.writeHead(403);
      res.end();
      return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end("Not found: " + urlPath);
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      res.end(data);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function copyAsset(name) {
  const src = path.join(ROOT, name);
  const dest = path.join(DIST, name);
  if (!fs.existsSync(src)) {
    console.warn(`  (skip) ${name} not found`);
    return;
  }
  await fsp.cp(src, dest, {
    recursive: true,
    // Pre-optimization image backups - big (~80MB), never referenced by any
    // page, deliberately excluded from the repo itself via .gitignore.
    filter: (p) => !path.basename(p).startsWith("_originals") && !p.includes(`${path.sep}_originals${path.sep}`),
  });
}

async function main() {
  await fsp.rm(DIST, { recursive: true, force: true });
  await fsp.mkdir(DIST, { recursive: true });

  console.log("Copying static assets...");
  for (const name of COPY_ASSETS) {
    await copyAsset(name);
  }

  const server = await startServer(ROOT);
  const port = server.address().port;
  console.log(`Local server on http://127.0.0.1:${port}`);

  const browser = await chromium.launch();
  const failures = [];

  try {
    for (const pageName of PAGES) {
      const page = await browser.newPage();
      const url = `http://127.0.0.1:${port}/${pageName}`;
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
        // Wait for the DC runtime to finish hydrating: #dc-root exists,
        // has content, and no raw {{ }} placeholders remain.
        await page.waitForFunction(
          () => {
            const root = document.getElementById("dc-root");
            return (
              root &&
              root.children.length > 0 &&
              !root.innerHTML.includes("{{")
            );
          },
          { timeout: 20000 }
        );
        const snapshot = await page.evaluate(() => document.getElementById("dc-root").innerHTML);
        if (snapshot.includes("{{")) {
          throw new Error("rendered snapshot still contains a raw {{ }} placeholder");
        }

        const source = await fsp.readFile(path.join(ROOT, pageName), "utf8");
        if (!source.includes("</body>")) {
          throw new Error("source file has no </body> to inject the snapshot before");
        }
        const injected = source.replace(
          "</body>",
          `<noscript id="seo-snapshot">\n${snapshot}\n</noscript>\n</body>`
        );
        await fsp.writeFile(path.join(DIST, pageName), injected, "utf8");
        console.log(`  ok    ${pageName}`);
      } catch (err) {
        failures.push({ pageName, err });
        console.error(`  FAIL  ${pageName}: ${err.message}`);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
    server.close();
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} page(s) failed to prerender. Not leaving a partial dist/.`);
    process.exit(1);
  }

  console.log(`\nDone. ${PAGES.length} pages prerendered into dist/`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
