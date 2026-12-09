# Recording Lab

A session audio recorder for English training: record with a DJI Mic 2 or the device's own microphone, clean the sound up (gain, 5-band EQ, noise filter), export WAV / FLAC / MP3, and look at stress and intonation sentence by sentence.

One web app, three ways to run it:

| Where | How | Recording | Saving |
|---|---|---|---|
| Android | `Recording-Lab-x.y.z.apk` from the latest release | DJI Mic 2 (USB-C receiver) or phone mic | `Download/Recording Lab/`, or the share menu for Google Drive |
| Windows | `Setup` EXE (installs) or `portable` EXE (runs as is) | DJI Mic 2 receiver, any USB/Bluetooth mic | Save dialog; "Google Drive" opens your Drive for desktop folder |
| Browser preview (claude.ai artifact) | — | not allowed by the page sandbox | `.mp3`, or `.zip` for WAV/FLAC; Google Drive via the connector |

Every push to `main` builds both apps in GitHub Actions and publishes them as a release (`v0.1.<run number>`). Pull requests build them too: download from the run's Artifacts.

## What it does

**Record** — live waveform and level meter, input picker (picks the DJI Mic 2 automatically when its receiver is plugged in), takes list with undo on delete, export sheet:
- WAV 16-bit, 24-bit or 32-bit float
- FLAC 16 or 24-bit (encoder in `engine.js`, checked bit-exact against ffmpeg)
- MP3 128 / 192 / 320 kbps (lamejs)
- optional: apply gain, EQ and noise filter to the exported file

**Analyse** — intonation curve (YIN pitch tracking), loudness per word, the stressed word in red, normal and ×0.5 playback, and "compare with a model": another take's curve over yours with stress, pitch range and speaking rate side by side. Type the sentence to label the words (boundaries are estimated from the loudness envelope).

Interface in English or French (content translated too). Follows the system light/dark theme.

## Layout

```
web/                  the app (plain HTML/JS, no build step)
  index.html          UI: Record + Analyse tabs
  engine.js           audio engine, UI-free: analyse, segment, render (gain/EQ/noise), WAV/FLAC/MP3 encoders
  skin-mono.css       the look: CSS variables only (Mono UI)
  fonts/              bundled Space Grotesk + JetBrains Mono (offline)
  lame.min.js         MP3 encoder (lamejs, LGPL)
  sample.wav          demo sentence (synthetic voice)
android/              WebView wrapper (Java, Gradle); copies web/ into assets at build time
windows/              Electron wrapper; copies web/ in CI
.github/workflows/    builds the APK and EXEs, publishes releases from main
```

## Reusing it in Emerald tools

- `engine.js` has no UI and no dependencies: include it and call `RLab.analyse`, `RLab.segment`, `RLab.render`, `RLab.encodeWav/encodeFlac/encodeMp3`. The API is documented at the top of the file.
- The UI reads colours, fonts, radius and shadows only from the variables in `skin-mono.css`. An Emerald skin is a second CSS file with the same variable names (`--bg --ink --mut --surf --hi --onhi --font-ui --font-num --radius --line --shadow-btn --shadow-panel`); load it instead of `skin-mono.css`.
- Host features are behind one switch (`HOST` in `index.html`): `AndroidHost` (Android bridge), `electronHost` (Windows preload), or the claude.ai capabilities on the web.

## Run locally

- Web: serve `web/` with any static server (`python -m http.server` inside `web/`). The microphone needs `localhost` or HTTPS.
- Windows: `cd windows && xcopy ..\web web /E /I && npm install && npm start`
- Android: open `android/` in Android Studio, or `gradle -p android assembleRelease` (Gradle 8.9, JDK 17).

## Licences

lamejs is LGPL-3.0; Space Grotesk and JetBrains Mono are under the SIL Open Font License (texts in `web/fonts/`).
