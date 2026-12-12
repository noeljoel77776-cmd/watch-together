// Real OS-level fullscreen can't be tested with the extension loaded (Chrome denies fullscreen
// in persistent test profiles), so this checks the fullscreen hand-off on its own: the real
// fs-main.js runs in every frame, and a stand-in plays content.js's part (fs-video / fs-toggle
// -> fs-do -> fs-result). Proves the click's permission survives the message hops, including
// from a cross-origin iframe player.
import { chromium } from "playwright";
import http from "node:http";
import { readFileSync, createReadStream, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const FS_MAIN = readFileSync(join(HERE, "..", "fs-main.js"), "utf8");

const server = http.createServer((req, res) => {
  const path = req.url.split("?")[0];
  if (path === "/movie.mp4") {
    res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": statSync(join(HERE, "movie.mp4")).size });
    return createReadStream(join(HERE, "movie.mp4")).pipe(res);
  }
  let file = { "/framed.html": "framed.html", "/player.html": "player.html" }[path] || "index.html";
  const html = readFileSync(join(HERE, file), "utf8").replace("__PORT__", server.address().port);
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(html);
});
await new Promise((r) => server.listen(0, r));
const URL_ = `http://localhost:${server.address().port}/`;

// Stand-in for content.js (top frame): same messages, same order.
const FAKE_CONTENT = `
  document.documentElement.setAttribute('data-wt-room', '');
  if (window === window.top) {
    window.addEventListener('message', (e) => {
      const w = e.data && e.data.__wt;
      if (w === 'fs-video' || w === 'fs-toggle') window.postMessage({ __wt: 'fs-do', id: 'x' }, '*');
      if (w === 'fs-result') window.__fsResult = e.data;
    });
  }`;

let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`); };

const browser = await chromium.launch({ channel: "chromium", headless: true });
const ctx = await browser.newContext();
await ctx.addInitScript(FS_MAIN);                       // every frame, like manifest all_frames + MAIN
await ctx.addInitScript({ content: `document.addEventListener('DOMContentLoaded', () => {${FAKE_CONTENT}})` });
const page = await ctx.newPage();
const state = () => page.evaluate(() => ({ fs: document.fullscreenElement && document.fullscreenElement.tagName, res: window.__fsResult }));
const wait = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await page.waitForTimeout(100); } return false; };

// 1) Site calls video.requestFullscreen() on a top-level <video>
await page.goto(URL_);
await page.click("#fsv");
check("bare video: whole page goes fullscreen (not the video)", await wait(async () => (await state()).fs === "HTML"), JSON.stringify(await state()));
await page.evaluate(() => document.exitFullscreen()); await page.waitForTimeout(300);

// 2) Player inside a cross-origin iframe calls container.requestFullscreen()
await page.goto(URL_ + "framed.html");
await page.frameLocator("#player").locator("#fsbtn").click();
check("iframe player: top page goes fullscreen from a click inside the iframe", await wait(async () => (await state()).fs === "HTML"), JSON.stringify(await state()));
check("iframe player: iframe itself did not go fullscreen", (await state()).fs !== "IFRAME");

// 3) Without a room, sites behave exactly as before (no interference)
await page.evaluate(() => document.exitFullscreen()); await page.waitForTimeout(300);
await page.goto(URL_);
await page.evaluate(() => document.documentElement.removeAttribute("data-wt-room"));
await page.click("#fsv");
check("no room: the site's own fullscreen is untouched", await wait(async () => (await state()).fs === "VIDEO"), JSON.stringify(await state()));

await browser.close();
server.close();
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
