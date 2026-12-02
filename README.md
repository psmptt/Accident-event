# รายงานอุบัติเหตุอุตสาหกรรมโลก

A single-page dashboard for tracking major global industrial accident events (explosions, fires, chemical leaks). Built for safety engineering teams. The UI is in Thai.

---

## Features

- **Interactive world map** (Leaflet + OpenStreetMap) with markers colored by severity
- **Monthly summary table** for the current year, with the current month highlighted
- **Monthly bar chart** of events, fatalities and injuries
- **Event cards** for a selected month, newest first, with paging and month navigation
- **Automatic data updates**: a daily Vercel Cron job asks Gemini (with Google Search grounding) for new accidents and commits them to `data/accidents.json`
- **Update button** in the page header to run the same update on demand (asks for the admin secret)
- **Buddhist era (พ.ศ.)** dates throughout, responsive on desktop and mobile

## Marker colors

| Color | Meaning |
|-------|---------|
| Red | Fatalities reported |
| Orange | Injuries only |
| Blue | No casualties |

---

## Project structure

```
├── index.html                # Single-page frontend (map, table, chart, cards, update button)
├── api/
│   └── update-accidents.js   # Serverless function: Gemini search -> validate -> commit to GitHub
├── data/
│   └── accidents.json        # Accident data store (newest first)
└── vercel.json               # Routing, function duration, cache header, daily cron (06:00 UTC)
```

---

## Deploy to Vercel (free)

1. Push this repository to GitHub
2. Go to [vercel.com](https://vercel.com) and choose **Add New Project**, then import the repository
3. In **Project Settings, Environment Variables**, add:

   | Variable | Value |
   |----------|-------|
   | `GEMINI_API_KEY` | Key from [aistudio.google.com](https://aistudio.google.com) |
   | `GITHUB_TOKEN` | GitHub personal access token with `repo` scope |
   | `GITHUB_REPO` | `owner/repo`, for example `tanasatit/Accident-event` |
   | `CRON_SECRET` | Random secret, for example `openssl rand -hex 32` |
   | `GITHUB_BRANCH` | Optional, defaults to `main` |
   | `GEMINI_MODEL` | Optional, overrides the default model name in the code |

4. Deploy. The cron in `vercel.json` calls `/api/update-accidents` daily

`CRON_SECRET` is required. Without it the endpoint refuses every request.

---

## How the data update works

1. Gemini searches the web for accidents in the last 7 days. The daily overlap lets a few missed days recover. Ranges are split into 7-day pieces, run up to 3 at a time
2. Each record is validated (date, coordinates, counts, http/https link). Temporary Google redirect links are resolved to the real article; records without a usable link are skipped
3. Duplicates are dropped by article URL, or by same date + country + shared place name
4. Ids are renumbered in chronological order (oldest = 1) and the file is committed to GitHub, which triggers a redeploy

New data appears on the site about a minute after a successful update. Records with no source link show a "search for related news" link instead.

To backfill a longer range manually (up to 30 days): `POST /api/update-accidents?days=30` or `?from=YYYY-MM-DD&to=YYYY-MM-DD`, with header `x-cron-secret: <secret>`. Add `&debug=1` to see Gemini's raw output without saving.

---

## Adding events by hand

Edit `data/accidents.json` and add an object to the array, using the next free `id`:

```json
{
  "id": 23,
  "date": "2026-06-01",
  "location": "ชื่อสถานที่, ประเทศ",
  "country": "Country",
  "lat": 0.0000,
  "lng": 0.0000,
  "event": "คำอธิบายเหตุการณ์เป็นภาษาไทย",
  "fatalities": 0,
  "injuries": 0,
  "reference": "https://source-url.com"
}
```

Commit and push; Vercel redeploys automatically. Ids are renumbered the next time the updater adds a record.

---

## Local development

No build step. For the page only, serve the project root with any static server:

```bash
python3 -m http.server 8000
```

To run the serverless function locally, copy `.env.sample` to `.env`, fill it in, and use the Vercel CLI:

```bash
npm i -g vercel
vercel dev
```

---

## Tech stack

| Component | Technology |
|-----------|-----------|
| Frontend | Vanilla HTML/CSS/JavaScript |
| Map | [Leaflet](https://leafletjs.com) 1.9.4 + OpenStreetMap |
| Chart | [Chart.js](https://www.chartjs.org) 4.4.4 |
| Font | Sarabun, Plus Jakarta Sans (Google Fonts) |
| AI | Gemini with Google Search grounding (Google AI Studio) |
| Hosting | Vercel (static + serverless + cron) |

No npm install and no build step. Leaflet and Chart.js are loaded from CDNs with integrity hashes.
