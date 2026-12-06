# AniWorld — Patch Notes

Online streaming extension for Seanime, for aniworld.to (German dub and sub).

---

## At a glance

### Auto matching
- **Seasons** are found from the title: "Season 2", "2nd Season", "II", "×2",
  and a plain trailing number when the show has that season (KonoSuba 2).
  Otherwise the season is picked by its episode count.
- **Seasons split into parts** on AniList but not on AniWorld (Durarara!!×2
  Shou, Ten and Ketsu) each open only their own episodes, numbered from 1.
- **Movies, OVAs, ONAs and specials** are matched against the Filme tab by
  title (German or English), episode titles, season, type and length.
- **Bundled entries** that Seanime shows as one media play every part
  (KonoSuba Bonus Stage, My Hero Academia: Make It! Do-or-Die).
- **OVA sets** show only their own episodes (My Hero Academia Season 5 OVAs:
  HLB and Laugh! As if you are in hell, 2 episodes instead of 25).
- **Films listed as episodes of a season** open only their own episode
  (the Garden of Sinners: Chapter 3 → episode 3, Chapter 8 → Epilog).
- The same media now matches the same way whether Seanime searched with the
  Japanese or the English title (Slime OADs vs. The Slime Diaries).

### Manual matching
- Lists every season and every Filme entry of a show, with **English titles**.
- German-only Filme titles are found too (Slime: Scarlet Bond).

### Playback
- VOE and Vidmoly, in German dub or with German subtitles.
- If an episode has no German dub, the subtitled version plays instead of
  loading forever.

### Reliability
- A clear message in the log when the internet provider blocks the site.
- Patch notes show in Seanime's extension details.

---

## Version history

### 1.2.2 · 6 Dec 2026
- Patch notes added to the extension details in Seanime.
- Description fixed.

### 1.2.1 · 6 Dec 2026
- Films that a show lists as the episodes of a season open only their own
  episode instead of the whole season (the Garden of Sinners chapters 1–8).
- Picked by the film's title, or by its "Chapter N" number. Seasons of
  normal episodes are not affected.
- If a film still shows the whole season: remove its manual match and empty
  the stream cache once.

### 1.2.0 · 4 Dec 2026
- Cleaner code with no change in behaviour (identical results in all 629
  test scenarios).
- Version numbering reset from 1.4.0 to 1.2.0.

### 1.4.0 · 4 Dec 2026
- "×2" counts as season 2 (Durarara!!×2).
- Seasons split into several AniList entries open only their own episodes,
  numbered from 1.
- More search retries for long titles.

### 1.1.0 – 1.3.0 · 3–4 Dec 2026
- Auto matching for seasons, movies, OVAs, ONAs and specials, including
  bundled entries and OVA sets (see *At a glance*).
- Manual matching with English titles, listing seasons and Filme entries.
- Same results for Japanese and English titles.
- Subtitled version plays when an episode has no German dub.
- Log message when the site is blocked by the internet provider.
