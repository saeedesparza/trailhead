# Demo video

`trailhead-demo.mp4` (about 85 s, 1920×1080) is made entirely by `record.mjs`, with no hand editing:

1. Playwright drives two browsers against the live site, a phone (left) and a laptop (right), signed into one throwaway account. It shows logging, sign up, cross-device sync, logging offline and syncing on reconnect, Lifts, a delete syncing across devices, and the Coach tab.
2. Each caption is time-stamped as the script runs and saved to `trailhead-demo.srt`.
3. Chromium draws the labels and captions as PNGs. ffmpeg puts the two recordings side by side and overlays each caption for its time span. Homebrew's ffmpeg has no `drawtext`/`subtitles` filters, which is why the text is drawn this way.
4. ffprobe checks the length and the script fails if it isn't 60–120 s.

```
brew install ffmpeg && npx playwright install chromium
node demo/record.mjs                                   # against https://saeedesparza.github.io/trailhead/
SUPABASE_SECRET_KEY=... node demo/record.mjs           # also deletes the throwaway account afterwards
```

Raw recordings go to `demo/raw/`, which is gitignored.
