# AniWorld — Patch Notes

Online streaming extension for Seanime, for aniworld.to (German dub and sub).

## 1.2.2 · current

### Long-running shows
- Shows that AniWorld splits into many seasons now load every episode, not just season 1 (e.g. Naruto, Bleach, InuYasha, Hikaru no Go).
- Still-running shows load everything AniWorld has (e.g. One Piece, Detective Conan, Shin-chan).

### Auto Match
- Tested live against AniWorld's catalogue: about 94% of the 2,100 shows checked now match automatically to the right show and episode count.
- Remakes are told apart from the original (e.g. Saint Seiya 1986 vs. 2019, Kanon 2002 vs. 2006).
- Shows with very short or unusual names are found (e.g. X, C³, Chibi☆Devi!).
- No more unrelated shows as a fallback (e.g. New Fist of the North Star no longer opens Shin-chan).

### Movies, OVAs and specials
- Every naming style used on AniWorld's Filme tabs is now understood, e.g. [Bonus], [Recap], [Episode 0], [S2], [Season 1], [Compilation Movie], [ONA], including typos like [Spcecial]. These entries now load and land in the right season.

### Reliability
- When AniWorld says "too many requests", the extension waits briefly and tries again instead of failing.
- Fewer requests per match, since pages are reused for a few minutes.

## 1.2.0

### New
- VOE added as a server, alongside Vidmoly.

### Manual Match
- Fixed: searching for a name now brings up every entry of that anime: all seasons, movies, OVAs and specials, with English titles.

### Auto Match
- Most shows now match automatically to whatever is selected in Seanime, including sub-entries such as OVAs, specials and movies (e.g. KonoSuba Bonus Stage, My Hero Academia OVAs, the Garden of Sinners).
- Seasons are filtered correctly: selecting a season brings up that season's actual episodes (e.g. Durarara!!×2).

### Playback
- If an episode has no German dub, the subtitled version plays instead.
