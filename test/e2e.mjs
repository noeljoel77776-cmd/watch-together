// End-to-end test: two separate Chromium profiles (= two people) load the extension,
// one creates a room, the other opens the invite link, then we check sync + chat.
import { chromium } from "playwright";
import http from "node:http";
import { createReadStream, statSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = join(HERE, "..");

// Static server with Range support (needed for video seeking).
const server = http.createServer((req, res) => {
  const path = req.url.split(/[?#]/)[0];
  const file = join(HERE, { "/movie.mp4": "movie.mp4", "/framed.html": "framed.html", "/player.html": "player.html" }[path] || "index.html");
  if (path === "/framed.html") {
    const html = readFileSync(file, "utf8").replace("__PORT__", server.address().port);
    res.writeHead(200, { "Content-Type": "text/html" });
    return res.end(html);
  }
  const size = statSync(file).size;
  const type = file.endsWith(".mp4") ? "video/mp4" : "text/html";
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
  if (m) {
    const start = +m[1], end = m[2] ? +m[2] : size - 1;
    res.writeHead(206, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
    createReadStream(file, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Length": size });
    createReadStream(file).pipe(res);
  }
});
await new Promise((r) => server.listen(0, r));
const URL_ = `http://localhost:${server.address().port}/`;

async function person(label) {
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "wt-")), {
    channel: "chromium", headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--autoplay-policy=no-user-gesture-required", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  });
  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker");
  const page = ctx.pages()[0] || await ctx.newPage();
  page.on("console", (m) => { if (/WatchTogether|error/i.test(m.text())) console.log(`  [${label} console] ${m.text()}`); });
  await sw.evaluate((n) => chrome.storage.local.set({ name: n }), label);
  return { ctx, sw, page, label };
}

const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`); };
const vid = (p) => p.page.evaluate(() => { const v = document.querySelector("video"); return { t: +v.currentTime.toFixed(2), paused: v.paused }; });
const waitFor = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 250)); } return false; };
const roomState = (p) => p.sw.evaluate(async () => (await chrome.storage.session.get("wt")).wt);

const A = await person("Noel");
const B = await person("Love");
try {
  // A opens the movie and creates a room (same thing the popup's Create button does).
  await A.page.goto(URL_);
  await A.page.waitForFunction(() => document.querySelector("video").readyState >= 1);
  const code = "T" + Math.random().toString(36).slice(2, 7).toUpperCase().replace(/[^A-Z0-9]/g, "X").padEnd(5, "X");
  await A.sw.evaluate(async ({ code, url }) => {
    const [tab] = await chrome.tabs.query({ url: url + "*" });
    await startRoom("host", code, tab.id);
  }, { code, url: URL_ });
  check("host room opens on PeerJS", await waitFor(async () => (await roomState(A))?.state === "waiting"), `code=${code}`);

  // A has a relay configured -> it travels inside the invite link.
  const fakeRelay = { urls: "turn:127.0.0.1:3478", username: "u1", credential: "p1" };
  await A.sw.evaluate((r) => chrome.storage.local.set({ relay: r }), fakeRelay);
  const invite = await A.sw.evaluate(({ url, code }) => inviteLink(url, code), { url: URL_, code });
  check("invite link carries room + relay", invite.includes("#wt=" + code + "&wr="), invite.slice(0, 80));

  // B opens the invite link -> auto-joins.
  await B.page.goto(invite);
  const linked = await waitFor(async () => (await roomState(A))?.state === "connected" && (await roomState(B))?.state === "connected", 30000);
  check("partner joins via invite link", linked);
  check("invite hash removed from her URL", !B.page.url().includes("wt="), B.page.url());
  check("relay settings handed to partner", await (async () => { const r = (await B.sw.evaluate(() => chrome.storage.local.get("relay"))).relay || {}; return r.urls === fakeRelay.urls && r.username === fakeRelay.username && r.credential === fakeRelay.credential; })());
  check("connection route detected", await waitFor(async () => ["direct", "relay"].includes((await roomState(A))?.route), 8000), (await roomState(A))?.route);
  check("partner names exchanged", (await roomState(A)).partner === "Love" && (await roomState(B)).partner === "Noel");
  check("chat panel visible", await B.page.locator("#watchtogether-root .panel").isVisible());

  // A presses play -> B plays.
  await A.page.evaluate(() => document.querySelector("video").play());
  check("play syncs to partner", await waitFor(async () => !(await vid(B)).paused));

  // A seeks to 1:30 -> B jumps there.
  await A.page.evaluate(() => { document.querySelector("video").currentTime = 90; });
  check("seek syncs to partner", await waitFor(async () => Math.abs((await vid(B)).t - (await vid(A)).t) < 1.5 && (await vid(B)).t > 85), JSON.stringify([await vid(A), await vid(B)]));

  // B pauses -> A pauses (works in both directions).
  await new Promise((r) => setTimeout(r, 1500));
  await B.page.evaluate(() => document.querySelector("video").pause());
  check("pause syncs back to host", await waitFor(async () => (await vid(A)).paused));
  const [a, b] = [await vid(A), await vid(B)];
  check("both paused at same moment", Math.abs(a.t - b.t) < 1, JSON.stringify([a, b]));

  // Play again and confirm they stay together for a while.
  await A.page.evaluate(() => document.querySelector("video").play());
  await waitFor(async () => !(await vid(B)).paused);
  await new Promise((r) => setTimeout(r, 6000));
  const [a2, b2] = [await vid(A), await vid(B)];
  check("still in sync after 6s of playback", Math.abs(a2.t - b2.t) < 1.5 && !a2.paused && !b2.paused, JSON.stringify([a2, b2]));

  // Chat A -> B and B -> A.
  await A.page.locator("#watchtogether-root input").pressSequentially("I love this scene ❤️", { delay: 10 });
  check("typing indicator shows for partner", await waitFor(async () => B.page.locator("#watchtogether-root .typing").isVisible(), 4000));
  await A.page.locator("#watchtogether-root .send").click();
  check("chat reaches partner", await waitFor(async () => (await B.page.locator("#watchtogether-root .msgs").innerText()).includes("I love this scene")));
  await B.page.locator("#watchtogether-root input").fill("me too 😘");
  await B.page.keyboard.press("Enter");
  check("chat reply comes back", await waitFor(async () => (await A.page.locator("#watchtogether-root .msgs").innerText()).includes("me too")));

  // Typing a space in chat must not pause the movie.
  const before = await vid(A);
  await A.page.locator("#watchtogether-root input").press(" ");
  check("typing in chat doesn't trigger site shortcuts", (await vid(A)).paused === before.paused);

  // Reaction.
  await A.page.locator('#watchtogether-root .reacts button[data-e="🔥"]').click();
  check("reaction floats on partner screen", await waitFor(async () => (await B.page.locator("#watchtogether-root .float").count()) > 0, 5000));

  // Video call: both turn on cameras -> each sees the other's live circle.
  const camSize = (p) => p.page.locator("#watchtogether-root .cam.cthem video").evaluate((v) => v.videoWidth).catch(() => 0);
  await A.page.locator("#watchtogether-root .cambtn").click();
  check("my camera circle shows", await waitFor(async () => A.page.locator("#watchtogether-root .cam.cme").isVisible(), 8000));
  check("partner sees my live video", await waitFor(async () => (await camSize(B)) > 0, 20000), `w=${await camSize(B)}`);
  await B.page.locator("#watchtogether-root .cambtn").click();
  check("I see partner's live video", await waitFor(async () => (await camSize(A)) > 0, 20000), `w=${await camSize(A)}`);
  check("partner circle visible on both", await A.page.locator("#watchtogether-root .cam.cthem").isVisible() && await B.page.locator("#watchtogether-root .cam.cthem").isVisible());
  check("partner audio track arrives", await A.page.locator("#watchtogether-root .cam.cthem video").evaluate((v) => v.srcObject && v.srcObject.getAudioTracks().length > 0));

  // Mute mic on B -> A sees the 🔇 badge.
  await B.page.locator("#watchtogether-root .cams").hover();
  await B.page.locator("#watchtogether-root .b-mic").click();
  check("mute shows on partner side", await waitFor(async () => A.page.locator("#watchtogether-root .cam.cthem .muted-ic").isVisible(), 5000));
  await B.page.locator("#watchtogether-root .b-mic").click();

  // Her page reloads (e.g. next episode) -> the call comes back by itself.
  await B.page.reload();
  check("call comes back after her page reloads", await waitFor(async () => (await camSize(A)) > 0 && (await camSize(B)) > 0 && await B.page.locator("#watchtogether-root .cam.cme").isVisible(), 25000));
  check("she sees my face (not initial) after reload", await waitFor(async () => !(await B.page.locator("#watchtogether-root .cam.cthem .avatar").isVisible()), 8000));
  check("movie sync still works after reload", await (async () => {
    await A.page.evaluate(() => { document.querySelector("video").currentTime = 30; });
    return waitFor(async () => Math.abs((await vid(B)).t - (await vid(A)).t) < 1.5);
  })());

  await A.page.screenshot({ path: join(HERE, "shot-host.png") });
  await B.page.screenshot({ path: join(HERE, "shot-partner.png") });

  // ---------------- Fullscreen keeps chat + reactions usable
  // NOTE: Chrome refuses ALL fullscreen in persistent (extension) test profiles, so here we
  // check everything except the final OS-level fullscreen; fullscreen-test.mjs covers that.
  const overlayOnTop = (p) => p.page.evaluate(() => {
    const root = document.getElementById("watchtogether-root");
    const panel = root && root.shadowRoot.querySelector(".panel");
    if (!panel || panel.classList.contains("hidden")) return false;
    const r = panel.getBoundingClientRect();
    if (r.width === 0 || r.bottom > innerHeight || r.right > innerWidth) return false;
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === root;
  });
  const chatWorks = async (text) => {
    await A.page.locator("#watchtogether-root input").fill(text);
    await A.page.locator("#watchtogether-root .send").click();
    return waitFor(async () => (await B.page.locator("#watchtogether-root .msgs").innerText()).includes(text), 8000);
  };
  const reactionWorks = async () => {
    await A.page.locator('#watchtogether-root .reacts button[data-e="😂"]').click();
    return waitFor(async () => (await B.page.locator("#watchtogether-root .float").count()) > 0, 4000);
  };
  const isTheater = (p) => p.page.evaluate(() => document.documentElement.hasAttribute("data-wt-theater"));
  const fsRequested = (p) => p.page.evaluate(() => document.documentElement.hasAttribute("data-wt-fs-denied") || document.fullscreenElement === document.documentElement);
  const fills = (p, sel) => p.page.evaluate((sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return r.left === 0 && r.top === 0 && r.width === innerWidth && r.height === innerHeight; }, sel);

  // (1) site sends the bare <video> fullscreen
  await A.page.locator("#fsv").click();
  check("FS bare video: switches to fullscreen-with-chat", await waitFor(async () => (await isTheater(A)) && await fsRequested(A), 5000));
  check("FS bare video: video fills the screen", await fills(A, "#v"));
  check("FS bare video: chat panel on top of the video", await overlayOnTop(A));
  check("FS bare video: chat works", await chatWorks("fullscreen chat 1"));
  check("FS bare video: reactions work", await reactionWorks());
  check("FS bare video: fallback hint shown when Chrome refuses", (await A.page.locator("#watchtogether-root .toasts").innerText()).includes("full screen"));
  await A.page.screenshot({ path: join(HERE, "shot-fs-video.png") });
  await A.page.keyboard.press("Escape");
  check("FS bare video: Esc restores the page", await waitFor(async () => !(await isTheater(A)), 4000));
  check("FS bare video: video back to normal size", !(await fills(A, "#v")));

  // (2) our own fullscreen button in the chat header
  await A.page.locator("#watchtogether-root .fsbtn").click();
  check("FS button: fullscreen with chat", await waitFor(async () => (await isTheater(A)) && await overlayOnTop(A) && await fills(A, "#v"), 5000));
  await A.page.locator("#watchtogether-root .fsbtn").click();
  check("FS button: toggles off", await waitFor(async () => !(await isTheater(A)), 4000));

  // (3) panel can be dragged off the player's controls
  const head = A.page.locator("#watchtogether-root .hinfo");
  const hb = await head.boundingBox();
  await A.page.mouse.move(hb.x + 20, hb.y + 10); await A.page.mouse.down();
  await A.page.mouse.move(200, 120, { steps: 8 }); await A.page.mouse.up();
  const pr = await A.page.locator("#watchtogether-root .panel").boundingBox();
  check("panel can be dragged", pr.x < 300 && pr.y < 200, JSON.stringify(pr));
  await head.dblclick();
  const pr2 = await A.page.locator("#watchtogether-root .panel").boundingBox();
  check("double-click header resets position", pr2.x > 800, JSON.stringify(pr2));

  // (4) movie site with the player inside a cross-origin iframe (most streaming sites)
  await A.page.goto(URL_ + "framed.html");
  await B.page.goto(URL_ + "framed.html");
  const fa = A.page.frameLocator("#player"), fb = B.page.frameLocator("#player");
  const fvid = (f) => f.locator("video").evaluate((v) => ({ t: v.currentTime, paused: v.paused }));
  await waitFor(async () => (await fa.locator("video").evaluate((v) => v.readyState)) >= 1 && (await fb.locator("video").evaluate((v) => v.readyState)) >= 1);
  await new Promise((r) => setTimeout(r, 2500));
  await fa.locator("video").evaluate((v) => { v.currentTime = 40; v.play(); });
  check("iframe player: play/seek syncs to partner", await waitFor(async () => { const b = await fvid(fb); return !b.paused && Math.abs(b.t - (await fvid(fa)).t) < 1.5; }, 12000), JSON.stringify([await fvid(fa), await fvid(fb)]));
  // minimise chat so it doesn't cover the player's fullscreen button
  await A.page.locator("#watchtogether-root .min").click();
  await fa.locator("#fsbtn").click();
  check("iframe player: its fullscreen button gives fullscreen-with-chat", await waitFor(async () => (await isTheater(A)) && await fsRequested(A), 5000));
  check("iframe player: player fills the screen", await fills(A, "#player"));
  await A.page.locator("#watchtogether-root .bubble").click();
  check("iframe player: chat panel on top", await overlayOnTop(A));
  check("iframe player: chat works in fullscreen", await chatWorks("fullscreen chat 2"));
  check("iframe player: reactions work in fullscreen", await reactionWorks());
  await A.page.screenshot({ path: join(HERE, "shot-fs-iframe.png") });
  await A.page.locator("#watchtogether-root .min").click();
  await fa.locator("#fsbtn").click();
  check("iframe player: its fullscreen button exits again", await waitFor(async () => !(await isTheater(A)), 4000));
  await A.page.locator("#watchtogether-root .bubble").click();

  // Popup screenshots (room + settings) for a visual check.
  const extId = new URL(A.sw.url()).host;
  const pop = await A.ctx.newPage();
  await pop.setViewportSize({ width: 340, height: 600 });
  await pop.goto(`chrome-extension://${extId}/popup.html`);
  await pop.waitForTimeout(800);
  await pop.screenshot({ path: join(HERE, "shot-popup-room.png") });
  await pop.locator('.tab[data-tab="settings"]').click();
  await pop.locator("#testRelay").click();
  check("relay test reports a dead relay clearly", await waitFor(async () => /No answer|Could not/.test(await pop.locator("#testResult").innerText()), 12000));
  await pop.screenshot({ path: join(HERE, "shot-popup-settings.png") });
  await pop.close();
  await A.page.bringToFront();

  // B leaves -> A notices.
  await B.ctx.close();
  check("host sees partner left", await waitFor(async () => (await roomState(A))?.state !== "connected", 20000));
} catch (e) {
  console.error("ERROR", e);
  results.push({ ok: false });
} finally {
  await A.ctx.close().catch(() => {});
  await B.ctx.close().catch(() => {});
  server.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
