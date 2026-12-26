# GTBCSS App — Black Liquid, Study Tools, Browser & Translate (all languages)

Main app files: **`Index.html`** / **`index.html`** (identical, single-file app — download either one).
The previous CodeHub demo is preserved as `codehub.html`.

> **Admin note:** the Admin page/upload UI was removed from the **frontend only**.
> The backend (Firebase/Firestore config, collections `books`, `mediaItems`, `announcements`)
> was **not changed** — existing content stays exactly as it is.

## Features

1. **Black Liquid dark mode** — Settings → Theme → **Black Liquid** (pure black liquid glass).
2. **Home page = announcements only** — study tools (calculator, GPA, flashcards, timer,
   converter…) live on their own **Study Tools page** (header toolbox icon, jump chips included).
3. **Browser page** — address bar + big in-app website view (86vh, fullscreen button ⛶),
   presets (Wikipedia, OpenStax, Khan Academy…), bookmarks, back/reload/open-outside.
   (Some websites block embedding — then use the "open outside" button.)
4. **Translate page — all world languages**:
   - Whole-app Google Translate: the language menu is filled with **every language Google
     Translate supports** (copied automatically from Google's own widget menu), with a
     106-language built-in fallback list.
   - Text translator: MyMemory first, Google Translate as automatic fallback, plus
     listen (text-to-speech), copy and language swap.
5. **Read-aloud** — "Listen" button on book/announcement detail pages.
6. **In-app playback** — books (PDF/Drive link), audio and video open inside the app
   via the Drive preview player / in-app reader, plus download buttons.
7. **Every device** — responsive layout for small phones (≤380px), phones, tablets and
   desktops: adaptive header/dock, single-column grids on small screens, 40px+ touch
   targets, safe-area padding, and 16px inputs (no iOS auto-zoom), `dvh` heights.
