# GTBCSS App — Admin, Drive Upload, Black Liquid, Tools, Browser & Translate

Main app files: **`Index.html`** / **`index.html`** (identical, single-file app — download either one).
The previous CodeHub demo is preserved as `codehub.html`.

## What was added (previous features were kept, nothing removed)

1. **Admin page** — header shield icon or Settings → Admin. Opens only with the admin password.
   The password is **never in the file as plain text** — only a salted SHA-256 hash is stored,
   so nobody can read it in the code. Wrong-password tries are throttled (5 tries → 30s lock).
   Admin can upload **announcements, books, audio and video**, see everything uploaded, and **delete** any item.
   File size/type: **no limit** — any file from the device file picker.
2. **Google Drive upload (no server / no run needed)** — in the Admin page:
   - One-time: create a Google OAuth **Client ID** (steps are inside the Admin page) and paste it there.
     It is saved only on the admin's own device.
   - Connect Drive → pick a file on your device → Upload. The file goes to Google Drive,
     is shared as "anyone with the link", and is published into the app (announcements page, library, audio/video pages).
   - Or paste an existing Google Drive / web link — books (PDF), audio and video then open **inside the app**
     (Drive preview player / in-app reader), plus a download button.
   - If Firestore rejects the write, the item is saved on that device only and the admin page says so.
3. **Black Liquid dark mode** — Settings → Theme → **Black Liquid** (pure black liquid glass).
4. **Home page = announcements only** — the study tools that were under Home (calculator, GPA,
   flashcards, timer, converter…) moved to their own **Study Tools page** (header toolbox icon).
5. **Browser page upgraded** — real address bar + in-app website view (iframe), presets
   (Wikipedia, OpenStax, Khan Academy…), bookmarks, back/reload/open-outside.
   (Some websites block embedding — then use the "open outside" button.)
6. **Google Translate page** — translate the whole app to Afaan Oromoo, Amharic, Tigrinya, English…
   plus a text translator with listen (text-to-speech) and copy.
7. **Extra**: "Listen" (read-aloud) button on book/announcement detail pages.

## Firestore rules suggestion (allow only signed-in admin writes)

```
match /books/{id}         { allow read: if true; allow write: if request.auth != null; }
match /announcements/{id} { allow read: if true; allow write: if request.auth != null; }
match /mediaItems/{id}    { allow read: if true; allow write: if request.auth != null; }
```
