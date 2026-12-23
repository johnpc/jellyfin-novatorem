# Jellyfin Novatorem

Generate SVG images showing your currently playing/watched media from Jellyfin.

## Endpoints

- `/api/music` - Currently playing or last listened music
- `/api/tv` - Currently watching or last watched TV show
- `/api/movie` - Currently watching or last watched movie
- `/api/book` - Currently listening or last listened audiobook (`AudioBook` items), with book-level progress
- `/api/game` - Currently playing, else most recently played Steam game, via the keyless Steam Community profile XML plus `steam-activity.json` on the `steam-data` branch (last played / first seen per game, refreshed every 30 min by the `Track Steam activity` GitHub Action; kept off `main` so data commits never trigger a deploy)

## Setup

1. Copy `.env.example` to `.env` and fill in your Jellyfin credentials (and `STEAM_ID64` for `/api/game`; set Steam profile + game details to Public)
2. Install dependencies: `npm install`
3. Run dev server: `npm run dev`
4. Access endpoints at `http://localhost:3000/api/music`, etc.

## Deploy

Deploy to Vercel:

```bash
vercel
```

Add environment variables in Vercel dashboard.

## Usage

Embed in your GitHub README:

```markdown
![Music](https://your-app.vercel.app/api/music)
![TV](https://your-app.vercel.app/api/tv)
![Movie](https://your-app.vercel.app/api/movie)
![Book](https://your-app.vercel.app/api/book)
![Game](https://your-app.vercel.app/api/game)
```
