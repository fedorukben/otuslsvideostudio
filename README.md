# SLS Video Studio

An internal Ontario Tech Student Learning Support site that turns a recorded narration into a finished explainer video: a 1920×1080 MP4 in Ontario Tech styling, with burnt-in captions, the official outro, and an `.srt` file.

People sign in with email and a password. Admins manage users, API keys and spending caps, and see every Claude call metered by person, stage and video.

## How it works

| Step | Where it runs | Cost |
| --- | --- | --- |
| 1. Upload narration (M4A/MP3/WAV), title, stream, optional script, tipsheet and notes | Browser | free |
| 2. Transcribe: **in-browser Whisper** (free, audio stays local) **or Chirp** (Google Cloud Speech-to-Text, metered, word-level timing). Chosen in Settings | Browser, or Chirp via the site | free, or about $0.08 per 5-minute video |
| 3. Math pass: spoken math to LaTeX, flag ambiguities and slips | Claude Haiku (or Gemini Hydrogen) via the site | < $0.01 |
| 4. **Checkpoint A**: you fix the transcript and the math | Browser | free |
| 5. Slide planning: writes a slide *spec* (JSON), not code | Claude Opus (or Gemini Carbon) via the site | ~$0.30–$0.60 |
| 6. Spec check (LaTeX, layout, timing), auto-fixed up to 3 rounds | Browser + Claude Sonnet | $0–$0.25 |
| 7. **Checkpoint B**: every slide shown; comment per scene | Browser (+ Sonnet for comments) | ~$0.10 per round |
| 8. Timing: each build matched to the words you say | Browser (Whisper) | free |
| 9. Render: slides (MathJax), captions, crossfades, white dip, outro; H.264 encode | Browser (WebCodecs) | free |
| 10. Audio: highpass, loudnorm to −16 LUFS, fades, AAC, outro audio | Browser (ffmpeg.wasm) | free |
| 11. Final check of key frames against the narration | Claude Haiku via the site | < $0.01 |

**Privacy.** With in-browser Whisper, the audio and the finished MP4 never leave the user's computer. With Chirp, the browser cuts the narration into pieces under a minute and uploads them through the site to Google's Recognize API in the chosen location (`us`, `eu`, or a region such as `northamerica-northeast1` in Montréal). Google doesn't keep audio sent to Recognize unless the Cloud project has opted in to data logging; the site deletes its own temporary copy as soon as the transcript is back. Either way, the finished MP4 stays on the user's computer; they're kept in the browser's IndexedDB. The server stores only accounts, settings, the transcript text, the slide spec and usage records (in Netlify Blobs). API keys are encrypted (AES-256-GCM) and never sent to a browser.

**Claude calls.** The browser queues each call at `/api/claude/start`. A Netlify *background function* makes the call (it can run up to 15 minutes), records token usage and cost, and the browser polls for the reply. Spending caps are checked before every call.

## Deploy to Netlify

1. **Add the outro clip.** Put the official outro in `public/assets/` as `OT_Outro_White.mp4` (the name `OT Outro White.mp4` with spaces also works). Without it, videos render with no outro and a warning. The reverse logo (`public/assets/logo-reverse.svg`) is already included, copied from the Ontario Tech design system.
2. **Put the folder in a Git repository** (GitHub, for example) and create a Netlify site from it. `netlify.toml` sets everything: on each deploy Netlify runs `npm run build`, which copies the browser libraries from npm into `public/vendor/`. That folder is **not** stored in Git, so GitHub's upload limits don't matter. You can also deploy with the Netlify CLI: `netlify deploy --prod`.
3. **Set environment variables** (Site configuration → Environment variables):
   - `JWT_SECRET`: a random string of 32+ characters (signs sign-in sessions).
   - `ENCRYPTION_SECRET`: a different random string of 32+ characters (encrypts API keys). **Don't change it later**, or stored keys can't be decrypted and must be re-added.
   - `SETUP_CODE`: a one-time code you'll type to create the first admin.

   To make a random string: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`
4. **Check that background functions are available** on your Netlify plan. The Opus planning call can take a few minutes, longer than a normal function's limit. If your plan doesn't include them, set `SYNC_CLAUDE=true`; the short stages will work, but planning may time out.
5. **Open the site.** You'll get *Create the admin account*: enter the setup code, your name, email and a password. This works only once.
6. **As admin:** add an Anthropic API key under **API keys**, set the monthly cap under **Settings**, and add people under **Users**. New users get a temporary password and choose their own at first sign-in.

## AI provider: Claude or Gemini

Admins choose under **Settings → AI provider** which AI does the text stages (math pass, slide planning, fixes, comments, frame check):

| Stage | Claude | Gemini |
| --- | --- | --- |
| Math pass, final frame check | Haiku | Hydrogen (`gemini-4-hydrogen`) |
| Automatic fixes, review comments | Sonnet | Neon (`gemini-4-neon`) |
| Slide planning | Opus | Carbon (`gemini-4-carbon`) |

Each has its own key under **API keys** (a Gemini key comes from Google AI Studio on a paid project; Carbon and Neon aren't on the free tier). Model IDs are editable per stage, and the price table covers both. The model names on progress steps and the indicator lights follow the setting. Switching applies to the next step of every video.

## API key problems

Every new key is checked with its service when it's added, and a key the service rejects can't be saved. If a key later turns out to be invalid, expired or missing a permission (Claude, Gemini, Chirp or ElevenLabs), the site:

- shows a pop-up explaining that the key isn't working; people who aren't admins are asked to **contact their manager** so the key can be replaced, and admins get a link to **API keys**;
- flags the key as *Expired*, *Invalid* or *Missing permission* on the API keys page, with a banner, and stops further calls with that key straight away (nothing is charged);
- lets the admin press **Test** to re-check a key; adding a new key for that service makes it active automatically.

## Transcription: Whisper or Chirp

Admins choose under **Settings → Transcription**:

- **In-browser Whisper** (default): free, private, but downloads a ~250 MB model the first time and times slides from pauses in the audio.
- **Chirp** (Google Cloud Speech-to-Text API v2, model `chirp_3`): metered by the second at $0.016 a minute (editable in Settings; Google's first 60 minutes a month are free, which the site doesn't count). The browser splits the narration at quiet points into pieces of at most 55 seconds (Recognize takes under a minute per request) and sends each as 16 kHz mono WAV; the server transcribes three at a time and puts the word times back on the recording's timeline. It returns a time for every word, so slides and captions line up exactly. Words from the video's title, script, tipsheet and notes are sent as speech-adaptation phrases to improve recognition. Model, location and language are set under **Settings → Transcription**. Transcription costs show on the Usage page as the `transcribe` stage (`google/chirp_3`), count toward the caps, and appear in the live cost.
  - **Key:** Chirp needs a service account, not an AI Studio key. In Google Cloud: pick a project with billing, enable the **Cloud Speech-to-Text API**, create a service account with the **Cloud Speech Client** role, add a **JSON key**, and paste or choose that file under **API keys → Chirp (transcription)**. The site checks it by transcribing one second of silence. A site that was set to AssemblyAI moves to Chirp automatically (AssemblyAI was removed in December 2026).

## Approval

**Settings → Approval** decides whether an admin must approve a video before it can spend anything:

- **No approval needed** (default).
- **AI cost estimate (step 0).** When a video is created, a cheap model (Haiku, or Hydrogen when the AI provider is Gemini; set as the "Cost estimate" stage) reads the title, script, tipsheet, notes, narration length and advanced-scene setting, plus what the last dozen finished videos actually cost stage by stage, and returns an estimate, a likely range and up to three reasons. It shows under the video's title and on the approval card, and approvals use it. The call costs a fraction of a cent, is charged to the video as the `estimate` stage, and is kept within a third to four times the formula below; if it fails, takes over 8 seconds or is turned off in Settings, the formula is used.
- **Approval when the estimate is over $X**: the site estimates each video's cost from the narration length. It starts at about $0.46 plus $0.04 a minute (plus transcription if Chirp is on) and learns from the real Claude cost of every finished video: a straight-line fit of cost against minutes, blended with the starting formula until there are enough videos (weight n/(n+5)). **Usage → Cost estimates** shows the current formula and estimated-versus-actual for recent videos. Each video records the estimate it was given.
- **Every video needs approval.**

Waiting videos appear under **Approvals** (with a count in the menu). An admin approves with a budget for that video (suggested at 1.5 times the estimate; blank means no per-video limit) or declines with a note the person sees. The server blocks every AI and transcription call for a video that is waiting, declined, or over its approved budget, and budgets can be raised afterwards. Admins' own videos are approved automatically.

## Audio clean-up and AI voice

Every video page from Checkpoint A on has an **Audio** card:

- **Enhance audio** (on by default; set per video, also on New video). When the video is rendered, the narration goes through noise reduction, a hum notch, a gentle voice EQ, a de-esser and light compression before the usual loudness normalisation. **Compare before and after** plays the same 12 seconds both ways.
- **False starts.** The site finds places where the narrator stopped and restarted ("look at the, look at the right hand end…"): repeated phrases, repeated small words, half words, and restarts the transcript check (Haiku) flags. Each one has **Listen** (now vs. with the cut), **Cut** and **Keep**, plus **Cut all**. A cut removes only that audio, at the quietest point, and the captions and timings follow. With Chirp word timings the cut is exact; with in-browser Whisper the position is estimated from pauses, so listen first. This works without ElevenLabs.

**AI voice (optional, per person).** On the **Voice** page each person can turn on an ElevenLabs Instant Voice Clone of their own voice. It's off until they turn it on. They read the built-in sample script (about 4 minutes, same mic and room as their narrations), upload it, and confirm consent. The sample goes to ElevenLabs once and isn't kept on the site. Then a **Fix a line with your AI voice** panel appears on their videos: pick a line, type what it should say, hear three takes (about a cent each), and choose one. The take is level-matched and spliced in at the pauses around the line, and later timings shift to fit. They can change stability, similarity, style and speed, try a sentence, replace the sample, or delete the voice (which removes it at ElevenLabs).

All edits (cuts and AI-voice fixes) are made in the browser. The original recording is kept, so **Undo all edits** puts everything back. Editing after a render shows a reminder to render again.

**Admin set-up.** Add an ElevenLabs key under **API keys** with only two permissions: **Text to Speech: Access** and **Voices: Write**. Leave everything else off and don't restrict it by IP (Netlify functions don't have fixed addresses). **Settings → Voice patching** has an on/off switch for the whole site, the model (Multilingual v2 by default) and prices per 1,000 characters. Voice usage appears on the Usage page by characters. Deleting a user deletes their voice.

## Using it

- Use **Chrome or Edge** on a laptop or desktop. Keep the tab open while it's working.
- The first transcription downloads the Whisper model (about 250 MB for *small*) from Hugging Face; after that it's cached. If campus networks block huggingface.co, pick a smaller model in Settings or test off-campus first.
- **Download the MP4 and SRT when it finishes.** They're kept only in that browser. You can re-render from the approved slides any time (a few cents).
- If a step fails, the video goes back to the previous checkpoint with the error shown, and nothing already paid for is lost.
- Remember: brand@ontariotechu.ca asks to be contacted before the Ontario Tech name or logo is used in a project.

## Admin metering

**Usage** shows, per month: total spend against the cap, videos started, calls, and average per video. It breaks spend down by person, by stage and model (with token counts), and by video, lists recent calls, and has a CSV export.

Caps:
- **Site cap:** blocks new calls once the month's total reaches it.
- **Per-person $ limit** and **per-person video limit:** set per user, or as defaults in Settings.

Costs are worked out from each response's token counts (input, cache writes, cache reads, output) using the price table in **Settings**. The defaults are USD per million tokens, from November 2026: Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50 (with higher rates for prompts over 100k tokens). Update the table if prices change.

## Slide spec

Claude writes JSON, and a fixed renderer draws it, so every video follows the same brand rules. Scenes are `title`, `content` or `summary`. Builds add, set or remove elements cumulatively, and each build is tied to a chunk of narration plus the first few words spoken there. Element types: `math` (optionally `boxed`), `text` (with inline `$math$`), `label`, `bullets`, `note`, `row` (side by side), `sequence` (tiles), `trap` (two ✗ rows and one ✓ row), and `step` (summary). Colour macros: `\blue{}`, `\orange{}`, `\navy{}`, `\grey{}`. You can download or hand-edit the spec at Checkpoint B.

### Diagrams and motion

A `diagram` element draws real shapes (`rect`, `line`, `circle`, `poly`, `dim` for dimension arrows, `text`) with LaTeX labels, in its own coordinate box. Shapes keep their ids from build to build, so when a later build `set`s the same diagram with new sizes the shapes **morph** smoothly into place; new shapes fade and grow in, removed ones fade out. Each build can choose a `transition` (`morph`, `fade` or `cut`, with a duration). The checker rejects shapes that fall outside the box or labels that overlap.

### Advanced animated scenes

For things a diagram can't do (continuous motion, a graph being traced, a limit shrinking), Claude can write an `advanced` scene: a short JavaScript `draw(ctx, t, info)` function that paints each frame of a fixed area under the slide heading, while the heading, captions and brand chrome stay standard. The code runs in a locked-down sandbox (separate origin, no network, no page access, a time limit per frame), and gets the brand colours, fonts and pre-rendered LaTeX images.

- On **New video**, choose *Let the planner decide*, *I'll describe them* (with notes such as "animate the corner shrinking to zero"), or *Off*.
- Admins can turn advanced scenes off for everyone in **Settings**.
- At Checkpoint B each animated scene has a **▶ Play scene** button for a preview with estimated timing.
- Advanced scenes make the plan longer, so expect a few cents more per video.

## Develop and test locally

```
npm install
npm run dev            # http://localhost:8888 with in-memory storage and a mock Claude API
npm run test:api       # in another terminal: auth, roles, keys, caps, metering, CSV
python3 dev/e2e_test.py   # full UI run in Chrome with Playwright (mock ASR + mock Claude)
```

The dev server's setup code is `letmein`. Run `npm run build` once after `npm install` to fill `public/vendor/` locally.

## Files

```
netlify/functions/   auth, admin, jobs, claude (+ claude-run-background)
netlify/lib/         shared helpers: storage, sessions, encryption, pricing, the Claude call
public/index.html, app.css, js/app.js        the interface
public/js/pipeline/  audio, asr, prompts, spec, render, timing, encode, run
public/vendor/       MathJax, ffmpeg.wasm, transformers.js, mp4-muxer, mp4box, Ubuntu fonts
dev/                 local server, mock Claude, tests, fixtures
```
