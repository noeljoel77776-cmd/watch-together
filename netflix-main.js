// Runs in Netflix's own page context: setting video.currentTime directly crashes
// Netflix's player, so seeks go through its internal player API instead.
window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data || e.data.__wt !== 'seek') return;
  try {
    const api = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
    const id = api.getAllPlayerSessionIds()[0];
    api.getVideoPlayerBySessionId(id).seek(Math.round(e.data.time * 1000));
  } catch (err) {
    console.warn('[WatchTogether] Netflix seek failed', err);
  }
});
