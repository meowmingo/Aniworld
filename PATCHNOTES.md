# AniWorld patch notes

Versions are the manifest version that Seanime shows. The numbering was reset
from 1.4.0 to 1.2.0 on 4 Dec 2026; Seanime offers an update whenever the
version changes, so the reset needed nothing from users.

## 1.2.2 (6 Dec 2026)
- Description fixed, and these notes added to the manifest so Seanime shows
  them in the extension's details.
- The header of provider.ts also describes films that are episodes of a
  season (see 1.2.1).

## 1.2.1 (6 Dec 2026)
- Films that a show lists as the episodes of a season, rather than in the
  Filme tab, now open only their own episode instead of the whole season.
  Example: the Garden of Sinners chapters are staffel-1 episodes 1-8, so
  Chapter 3 opens episode 3 and Chapter 8 (The Final Chapter) opens
  episode 8, Epilog.
- The episode is picked by the film's title ("Remaining Sense of Pain"), or
  by its "Chapter N" number as the N-th episode in page order. Only seasons
  whose rows are mostly tagged as films are used, so seasons of normal
  episodes are not affected.
- If a film still shows the whole season, remove its manual match and empty
  the stream cache once.

## 1.2.0 (4 Dec 2026, renumbered from 1.4.0)
- Tidier code with no change in behaviour (identical results on all 629 test
  scenarios).

## 1.4.0 (4 Dec 2026)
- "x2" / "×2" counts as season 2 (Durarara!!×2).
- When one AniWorld season holds several AniList entries (Durarara!!×2 Shou,
  Ten and Ketsu), each entry opens only its own episodes, renumbered from 1.
  Where the entry starts comes from ani.zip.
- Search retries also try the title without its last word, and its first
  word alone.

## 1.1.0 - 1.3.0 (3-4 Dec 2026)
- Series seasons are matched by season markers in the title ("Season 2",
  "2nd Season", "II", ...), by a bare trailing number when the show has that
  season (KonoSuba 2), or by episode count.
- Movies, OVAs, specials and ONAs are matched against the Filme tab: by
  title, by ani.zip episode titles, by season and kind tags, and by episode
  count, including runs of several entries that Seanime bundles into one
  media (KonoSuba Bonus Stage, My Hero Academia: Make It! Do-or-Die, the
  Season 5 OVAs HLB and Laugh! As if you are in hell).
- German titles in the Filme tab are matched too (Slime: Scarlet Bond).
- Manual match lists seasons and Filme entries with English titles.
- Results no longer depend on whether Seanime searched with the romaji or
  the English title (Slime OAD vs. The Slime Diaries).
- A clear log message when the internet provider blocks the site (the CUII
  copyright block page).
- Hosters: VOE and Vidmoly, with the German dub or the subtitled version.
