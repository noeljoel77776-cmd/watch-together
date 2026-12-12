# WatchTogether 💞

Watch movies in sync with your partner from anywhere: play/pause/seek sync, live video circles, chat, and floating reactions.
Works on any site with an HTML5 video (YouTube, Netflix, Prime, Disney+, most streaming sites).
Each person needs their own access to the movie (for example, both logged in to Netflix).

## Install (both of you)
1. Unzip `WatchTogether.zip` somewhere permanent (don't delete the folder afterwards).
2. Chrome → `chrome://extensions` → turn on **Developer mode** (top right).
3. **Load unpacked** → choose the `WatchTogether` folder. Pin the 💞 icon.

## If you can't connect: add a relay (one-time, ~3 minutes)
When you're on different networks (especially mobile data), a direct connection is often blocked.
The free public relays PeerJS used are shut down, so get your own free one:
1. Sign up at https://www.expressturn.com/ (or Metered Open Relay, or Cloudflare TURN).
2. Copy the TURN URL, username and password.
3. WatchTogether icon → ⚙ Settings → Relay server → TURN server → paste → **Test relay** → **Save**.
Only the person creating the room needs this; the invite link carries it to the other person.
The popup shows **Direct** or **Relay** once you're connected.

## Watch
1. You: open the movie → click the 💞 icon → type your name → **Create room on this tab** → **Copy invite link** → send it to her.
2. Her: open the link in Chrome → she joins automatically (or she opens the same movie, clicks 💞 and types the 6-letter code).
3. Play, pause or seek on either side and the other screen follows. Use the chat panel on the right; **–** minimizes it to a bubble.

## See each other 📹
Click **📹** in the chat panel. Chrome asks to use your camera and microphone: click **Allow**.
You both appear as live circles at the top of the movie: hers big, yours small. Drag them anywhere.
Hover the circles for 🎤 mute, 📷 camera off, ✕ turn off. **Use headphones** so the movie sound
doesn't go back through your mic. If you see "🔊 Tap to hear", click it once and her voice comes through.
The call comes back by itself if a page reloads (next episode).

## Full screen with chat ⛶
Use the site's own full-screen button as usual, or the ⛶ button in the chat header. While you're in a room,
WatchTogether makes the whole page full screen with the movie filling it, so chat, reactions and video
circles stay on top (also for players embedded in an iframe, which most movie sites use).
Esc or the same button exits. Drag the chat panel by its header to move it; double-click the header to reset.

If her browser blocks autoplay, she sees a **"Click to start watching together"** button.

## How it works
Peer-to-peer (WebRTC via PeerJS). Chat and sync go straight between your two browsers; the free PeerJS
server only introduces you. No video is streamed, only "play at 1:23:45"-type commands.

Test: `cd test && node e2e.mjs` (two headless browsers with fake cameras, 48 checks) and `node fullscreen-test.mjs` (real full screen hand-off).
