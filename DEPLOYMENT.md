# GTB website — Vercel deployment

The deployable static website is in `site/`:

- `site/index.html` — the attached General Tadesse Birru school application
- `site/robots.txt` — allows search-engine crawling
- `site/sitemap.xml` — canonical sitemap for `https://gtb.edu/`
- `site/vercel.json` — static-site headers and content types
- `site/favicon.svg` and `site/og-image.png` — browser/social-sharing assets

The existing GitHub Pages site has not been changed.

## Finish publishing on Vercel

Vercel is not connected to this Arena conversation yet. Connect the Vercel app in Arena, or import the repository directly into Vercel.

1. In Vercel, choose **Add New → Project** and import `moticode-gethub/Moti-`.
2. Select the branch containing these changes and set **Root Directory** to `site`.
3. Deploy the project.
4. Open **Project Settings → Domains** and add both:
   - `gtb.edu`
   - `www.gtb.edu`
5. Use the **exact DNS values shown in that Vercel project's Domains settings**. Vercel assigns project-specific values; do not copy an IP address or CNAME target from another project.
   - For the apex domain `gtb.edu`, add the recommended **A** record.
   - For `www.gtb.edu`, add the recommended **CNAME** record.
   - Remove conflicting A, AAAA, or CNAME records, but preserve unrelated records such as mail (MX) records.
6. Wait for DNS propagation and Vercel's automatic SSL certificate. Vercel's domain documentation explains that DNS and ownership verification are separate steps: [Vercel custom-domain setup](https://vercel.com/docs/domains/set-up-custom-domain).

## Search and account setup

- Submit `https://gtb.edu/sitemap.xml` in Google Search Console and Bing Webmaster Tools after the domain is live.
- If the app's Firebase login features are used, add `gtb.edu` and the Vercel deployment hostname to **Firebase Authentication → Settings → Authorized domains**.
- The uploaded file contained a time-limited signed Supabase image URL and unrelated Cloudflare challenge scripts. Those were removed/replaced before preparation; the school artwork now uses the artwork embedded in the application.

## `.edu` note

New `.edu` registrations are restricted to eligible accredited U.S. postsecondary institutions. An already registered or grandfathered domain may be different. Confirm that the institution and domain registration are eligible before pointing DNS at Vercel: [EDUCAUSE eligibility](https://domainlogin.educause.edu/legal/eligibility.html).
