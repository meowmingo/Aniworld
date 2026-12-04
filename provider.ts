/// <reference path="./online-streaming-provider.d.ts" />
/// <reference path="./core.d.ts" />

/**
 * AniWorld (aniworld.to) online streaming provider for Seanime.
 *
 * Site layout:
 *   /anime/<slug>                           show page (season tabs)
 *   /anime/<slug>/staffel-N                 season N, episodes restart at 1
 *   /anime/<slug>/staffel-0                 the "Filme" tab: movies and OVAs
 *   /anime/<slug>/staffel-N/episode-M       episode page with the hoster buttons
 *
 * Search result ids carry what findEpisodes needs, separated by "|":
 *   <slug>                    season 1
 *   <slug>|season:N           season N
 *   <slug>|movie:K            movie/OVA number K from the "Filme" tab
 *   <slug>|movie:K-L          entries K..L played as episodes 1..N (Seanime bundles)
 *   ... plus "|dub" for the German dub
 */
/** One entry of a show's "Filme" tab. */
type Film = { number: number; title: string; alt: string; tag: string; season: number };

class Provider {
  base: string = "https://aniworld.to";
  userAgent: string =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

  // Expanding a show into seasons/movies costs extra requests, so only the
  // first few search results get that treatment.
  manualLookupLimit: number = 5;
  autoLookupLimit: number = 3;
  maxMovies: number = 40;

  // Per-episode titles from ani.zip, per AniList id (Seanime searches twice per match).
  episodeTitleCache: { [id: string]: string[][] } = {};

  // The <script type="application/json"> block holding VOE's packed stream data.
  voePayloadRe: RegExp = /<script\b[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/i;

  getSettings(): Settings {
    return {
      episodeServers: ["VOE", "VidMoly"],
      supportsDub: true,
    };
  }

  // ================================================================== search

  async search(query: SearchOptions): Promise<SearchResult[]> {
    // Manual search sends an empty media object (id 0): treat that as no media.
    const given: any = (query as any).media;
    const media: any = given && given.id ? given : null;
    const dub = !!query.dub;

    // Every title Seanime knows for this media: the season marker ("II",
    // "2nd Season", ...) is often only in one of them. A manual search has no
    // media, so then only the typed text is available.
    const titles = this.collectTitles(query.query, media);
    const season = this.firstSeason(titles);

    // Movies, OVAs and specials live under "staffel-0" (the "Filme" tab) on
    // AniWorld. An ONA can be a film entry or a normal series.
    const format = media && media.format ? String(media.format).toUpperCase() : "";
    const filmFormat =
      format === "MOVIE" || format === "OVA" || format === "SPECIAL" || (!format && /\bmovie\b/i.test(query.query));
    const maybeFilm = filmFormat || format === "ONA";

    const term = this.searchTerm(query.query, maybeFilm);

    console.log("aniworld search: titles seen=" + JSON.stringify(titles));
    console.log(
      "aniworld search: query=" + JSON.stringify(query.query) + " -> term=" + JSON.stringify(term) +
        ", detected season=" + (season || "none") + ", format=" + (format || "?") +
        ", episodes=" + ((media && media.episodeCount) || "?") + ", dub=" + dub
    );

    // Seanime searches once with the romaji and once with the English title,
    // merges both result lists and keeps the closest title (the first one on a
    // tie). AniWorld's search can find different shows for each, so for a
    // film-like media search with every title and rank the same shows both times.
    const shows = media && maybeFilm ? await this.findShowsForTitles(titles, maybeFilm) : await this.findShows(term, maybeFilm);
    const single = (item: any) => this.makeResult(item, dub, season ? { season } : {});

    // Manual search: Seanime sends no media info and the text has no season
    // marker, so every result would map to season 1. Offer one entry per
    // season plus one per movie/OVA instead.
    if (!season && !media) {
      return this.expandShows(shows, this.manualLookupLimit, single, (item, slug) =>
        this.manualEntries(item, slug, dub, single)
      );
    }

    // Automatic match for a movie/OVA/special: score every film entry (and
    // every bundle of consecutive entries) against the media and return the
    // best one first.
    if (media && maybeFilm) {
      const ranked = await this.matchFilms(shows, media, titles, season, format, filmFormat, dub, query.query);
      if (ranked.length > 0) return ranked;
      // An ONA that fits no film entry is a normal series: fall through.
    }

    return this.seasonResults(shows, media, season, dub, single);
  }

  /** Series: the marked season, else the season with the media's episode count, else season 1. */
  async seasonResults(
    shows: any[],
    media: any,
    season: number,
    dub: boolean,
    single: (item: any) => SearchResult
  ): Promise<SearchResult[]> {
    const episodeTotal = media && media.episodeCount ? Number(media.episodeCount) : 0;
    if (!season && episodeTotal > 1) {
      return this.expandShows(shows, this.autoLookupLimit, single, async (item, slug) => {
        const chosen = await this.seasonByEpisodeCount(slug, episodeTotal);
        return [chosen > 1 ? this.makeResult(item, dub, { season: chosen }) : single(item)];
      });
    }
    return shows.map(single);
  }

  /** What to type into AniWorld's search: the title without season/format words. */
  searchTerm(text: string, maybeFilm: boolean): string {
    let term = this.stripSeasonMarkers(text).replace(/\b(?:the\s+)?movie\b/gi, "");
    if (maybeFilm) {
      // Only "(ONA)" or a trailing "OVA": a show can have such a word in its name.
      term = term
        .replace(/\(\s*(?:ova|oad|ona|tv|specials?)\s*\)/gi, "")
        .replace(/\s+(?:ova|oad|ona|specials?)\s*$/i, "");
    }
    term = term
      .replace(/\s+([:!?,])/g, "$1")
      .replace(/\s{2,}/g, " ")
      .replace(/[\s:\-–]+$/, "")
      .trim();
    return term || text;
  }

  /**
   * Every title of the media, then the typed query if it is not one of them.
   * The order doesn't depend on which title Seanime searched with, so its
   * romaji and English searches reach the same answer.
   */
  collectTitles(text: string, media: any): string[] {
    const titles: string[] = [];
    const add = (title: any) => {
      const t = String(title || "").trim();
      if (t && titles.indexOf(t) === -1) titles.push(t);
    };
    if (media) {
      add(media.englishTitle);
      add(media.romajiTitle);
      if (Array.isArray(media.synonyms)) for (const synonym of media.synonyms) add(synonym);
    }
    add(text);
    return titles;
  }

  /** First season number found in any of the titles, or 0. */
  firstSeason(titles: string[]): number {
    for (const title of titles) {
      const season = this.detectSeason(title);
      if (season) return season;
    }
    return 0;
  }

  /** Search AniWorld; movie titles rarely match the show name, so retry shorter. */
  async findShows(term: string, maybeFilm: boolean): Promise<any[]> {
    const shows = await this.suggestShows(term);
    if (shows.length > 0 || !maybeFilm) return shows;

    // Shorter forms of the title, most specific first: without a trailing
    // number, up to the first ":" or "-", up to the first ":", then the first
    // three words, then the first two.
    const candidates = [
      term.replace(/\s+\d+$/, ""),
      term.split(/\s*[:\-–]\s*/)[0],
      term.split(/\s*:\s*/)[0],
      term.split(/\s+/).slice(0, 3).join(" "),
      term.split(/\s+/).slice(0, 2).join(" "),
    ];
    const tried: string[] = [term];
    for (const candidate of candidates) {
      const shortTerm = candidate.trim();
      if (shortTerm.length < 3 || tried.indexOf(shortTerm) !== -1) continue;
      tried.push(shortTerm);
      console.log("aniworld search: no results, retrying with " + JSON.stringify(shortTerm));
      const found = await this.suggestShows(shortTerm);
      if (found.length > 0) return found;
    }
    return shows;
  }

  /**
   * Shows found by searching with each title of the media (at most four
   * distinct search terms), merged and ordered by how well their name fits.
   */
  async findShowsForTitles(titles: string[], maybeFilm: boolean): Promise<any[]> {
    const terms: string[] = [];
    for (const title of titles) {
      const term = this.searchTerm(title, maybeFilm);
      if (term && terms.map((t: string) => t.toLowerCase()).indexOf(term.toLowerCase()) === -1) terms.push(term);
    }
    // Sorted so both of Seanime's searches use the same terms in the same order.
    terms.sort();

    const shows: any[] = [];
    const seen: { [slug: string]: boolean } = {};
    for (const term of terms.slice(0, 4)) {
      for (const item of await this.findShows(term, maybeFilm)) {
        const slug = this.slugOf(item);
        if (!seen[slug]) {
          seen[slug] = true;
          shows.push(item);
        }
      }
    }

    const fit = (item: any) => this.nameFit(item.name, titles);
    shows.sort((a: any, b: any) => fit(b) - fit(a) || (this.slugOf(a) < this.slugOf(b) ? -1 : 1));
    console.log("aniworld search: shows for all titles: " + JSON.stringify(shows.map((item: any) => this.slugOf(item))));
    return shows;
  }

  /** Raw show list from AniWorld's suggest API ([] on any failure). */
  async suggestShows(term: string): Promise<any[]> {
    const res = await fetch(`${this.base}/api/search/suggest?term=${encodeURIComponent(term)}`, {
      headers: {
        "Accept": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "Referer": `${this.base}/`,
      },
    });

    const text = await res.text();
    if (!text || text.trim().startsWith("<")) {
      console.log("aniworld search: non-JSON response, status " + res.status + ": " + text.slice(0, 200));
      return [];
    }

    let data: any;
    try {
      data = JSON.parse(text);
    } catch (e) {
      console.log("aniworld search: JSON parse failed: " + text.slice(0, 200));
      return [];
    }

    if (!data || !Array.isArray(data.shows)) {
      console.log("aniworld search: unexpected response shape");
      return [];
    }
    return data.shows.filter((item: any) => item.url && item.url.indexOf("/anime/") === 0);
  }

  /** Turn each show into results; only the first `limit` shows are expanded. */
  async expandShows(
    shows: any[],
    limit: number,
    single: (item: any) => SearchResult,
    expand: (item: any, slug: string) => Promise<SearchResult[]>
  ): Promise<SearchResult[]> {
    const results: SearchResult[] = [];
    for (let i = 0; i < shows.length; i++) {
      if (i >= limit) {
        results.push(single(shows[i]));
        continue;
      }
      const expanded = await expand(shows[i], this.slugOf(shows[i]));
      for (const result of expanded) results.push(result);
    }
    return results;
  }

  /** Manual search entries for one show: its seasons, then its movies/OVAs. */
  async manualEntries(
    item: any,
    slug: string,
    dub: boolean,
    single: (item: any) => SearchResult
  ): Promise<SearchResult[]> {
    const nums = await this.seasonNumbers(slug);
    const seasons = nums.filter((n: number) => n > 0);
    const hasMovies = nums.indexOf(0) !== -1;

    const results: SearchResult[] = [];
    if (seasons.length > 1) {
      for (const n of seasons) {
        results.push(this.makeResult(item, dub, { season: n, title: `${item.name} (Staffel ${n})` }));
      }
    } else if (seasons.length === 1 || !hasMovies) {
      results.push(single(item));
    }

    if (hasMovies) {
      for (const film of await this.movieList(slug)) results.push(this.movieResult(item, film, dub));
    }
    return results;
  }

  // =============================================================== film tab

  /**
   * Entries of a show's "Filme" tab (staffel-0), in page order. Each table row
   * has a number, a German title and the original (usually English) title
   * with markers such as "[Movie]", "[OVA2 S5 E27]" or "[Episode S02E12.5]".
   */
  async movieList(slug: string): Promise<Film[]> {
    const page = await this.fetchText(`${this.base}/anime/${slug}/staffel-0`);
    const numbers = this.episodeNumbers(slug, 0, page).slice(0, this.maxMovies);

    // Read the table by row. If that fails, fall back to the tagged titles,
    // then to each entry's own page.
    let films: Film[];
    const rows = this.tableRows(page, numbers);
    const labels = rows ? [] : this.taggedTitles(page);
    if (rows) {
      films = numbers.map((n: number, i: number) => ({ number: n, title: rows[i].title, alt: rows[i].alt, tag: rows[i].tag, season: rows[i].season }));
    } else if (labels.length === numbers.length) {
      films = numbers.map((n: number, i: number) => ({ number: n, title: labels[i].title, alt: "", tag: labels[i].tag, season: 0 }));
    } else {
      // Each entry's page is one request, so only the first 20 are read.
      const titles = await Promise.all(numbers.map((n: number, i: number) => (i < 20 ? this.movieTitle(slug, n) : Promise.resolve(""))));
      films = numbers.map((n: number, i: number) => ({ number: n, title: titles[i], alt: "", tag: "", season: 0 }));
    }

    console.log(
      "aniworld search: " + slug + " has " + films.length + " movie/OVA entries: " +
        JSON.stringify(films.map((f) => (f.tag ? "[" + f.tag + "] " : "") + (f.title || f.alt) + (f.season ? " (S" + f.season + ")" : "")))
    );
    return films;
  }

  /** One parsed row per entry number, or null if any row can't be found. */
  tableRows(html: string, numbers: number[]): { title: string; alt: string; tag: string; season: number }[] | null {
    const nodes = this.textNodes(html);
    let cursor = nodes.findIndex((t: string) => /^titel$/i.test(t));
    if (cursor < 0) cursor = 0;

    const junk = /^(hoster|dub|sub|titel|sprache|wo anschauen|#)$/i;
    const rows: { title: string; alt: string; tag: string; season: number }[] = [];
    for (const n of numbers) {
      let i = -1;
      for (let j = cursor; j < nodes.length - 1; j++) {
        if (nodes[j] === String(n)) { i = j; break; }
      }
      if (i < 0) return null;

      // The row's text up to the next row's number: German title, then the
      // original title (some rows only have the latter).
      const texts: string[] = [];
      for (let j = i + 1; j < nodes.length && j <= i + 5; j++) {
        if (/^\d+$/.test(nodes[j])) break;
        if (!junk.test(nodes[j])) texts.push(nodes[j]);
      }
      if (texts.length === 0) return null;
      rows.push(this.parseFilmRow(texts.length >= 2 ? texts[1] : texts[0], texts[0]));
      cursor = i + 1;
    }
    return rows;
  }

  /** Title, German title, kind tag and season marker of one table row. */
  parseFilmRow(original: string, german: string): { title: string; alt: string; tag: string; season: number } {
    // The kind is in a bracket or parenthesis: [Movie], [OVA2 S4 E26], (OVA2 S5 E27), [Special 170+1] ...
    let tag = "";
    for (const group of original.match(/[\[(][^\])]*[\])]/g) || []) {
      if (/\b(?:movie|film)\b/i.test(group)) tag = "Movie";
      else if (/\b(?:ova|oad)\d*\b/i.test(group)) tag = "OVA";
      else if (/\bspecial\b/i.test(group)) tag = "Special";
    }

    // "S5 E26", "S02E12.5", "[S03E00]": the season the entry belongs to.
    const seasonMatch = (original + " " + german).match(/\bS(\d{1,2})\s*E\d/i);

    // Drop the marker groups; keep everything else, including "(1)" / "[Part 2]".
    const clean = (text: string) =>
      text
        .replace(/\s*[\[(]\s*(?:movie|film|ova|oad|special|episode|s\d{1,2}\s*e\d)[^\])]*[\])]/gi, " ")
        .replace(/\s+/g, " ")
        .trim();

    return { title: clean(original), alt: clean(german), tag, season: seasonMatch ? parseInt(seasonMatch[1], 10) : 0 };
  }

  /** Visible text pieces of a page, in order. */
  textNodes(html: string): string[] {
    return html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .split(/<[^>]+>/)
      .map((text: string) => this.decodeEntities(text).replace(/\s+/g, " ").trim())
      .filter((text: string) => text.length > 0);
  }

  /** Fallback reader: titles that end in a "[Movie]", "[OVA]" or "[Special]" tag. */
  taggedTitles(html: string): { title: string; tag: string }[] {
    const nodes = this.textNodes(html);
    let found: { title: string; tag: string }[] = [];
    for (let i = 0; i < nodes.length; i++) {
      const m = nodes[i].match(/^(.*?)\s*\[(Movie|OVA|Special)\]$/i);
      if (!m) continue;
      const title = m[1] || (i > 0 ? nodes[i - 1] : ""); // the tag may sit in its own element
      if (!title) continue;
      const tag = m[2].toUpperCase() === "OVA" ? "OVA" : m[2].charAt(0).toUpperCase() + m[2].slice(1).toLowerCase();
      found.push({ title, tag });
    }

    // A responsive layout can repeat the whole table; keep one copy.
    const half = found.length / 2;
    if (found.length > 1 && found.length % 2 === 0) {
      const same = found.slice(0, half).every((f, i) => f.title === found[half + i].title);
      if (same) found = found.slice(0, half);
    }
    return found;
  }

  // ========================================================== film matching

  /**
   * Rank what each show offers for a movie/OVA/special/ONA media and return
   * the results best first. The best one carries the exact title Seanime
   * searched with, so Seanime's own title comparison settles on it.
   * Returns [] when the media is an ONA that fits no film entry.
   */
  async matchFilms(
    shows: any[],
    media: any,
    titles: string[],
    season: number,
    format: string,
    filmFormat: boolean,
    dub: boolean,
    queryText: string
  ): Promise<SearchResult[]> {
    const total = Math.max(0, Number(media.episodeCount) || 0);
    const episodeTitles = await this.episodeTitles(media, total);
    const candidates: {
      score: number;
      evidence: boolean;
      film: boolean;
      slug: string;
      why: string;
      build: (title: string) => SearchResult;
    }[] = [];

    for (let i = 0; i < shows.length && i < this.autoLookupLimit + 1; i++) {
      const item = shows[i];
      const slug = this.slugOf(item);
      const nums = await this.seasonNumbers(slug);
      const hasFilms = nums.indexOf(0) !== -1;
      const showFit = this.nameFit(item.name, titles);

      // The media may be a show of its own (a movie or OVA series with its
      // own page). With a Filme tab next to it, the episode count must agree.
      if (filmFormat) {
        let isShow = this.sameName(item.name, titles);
        if (isShow && hasFilms) isShow = total > 1 && (await this.episodeCount(slug, season || 1)) === total;
        if (isShow || !hasFilms) {
          candidates.push({
            score: isShow ? 2.5 : showFit >= 0.8 ? 2 * showFit : 0.2 * showFit,
            evidence: isShow || showFit >= 0.8,
            film: false,
            slug,
            why: `${slug} as a show (name fit ${showFit.toFixed(2)})`,
            build: (title: string) => this.makeResult(item, dub, season ? { season, title: title || item.name } : { title: title || item.name }),
          });
        }
      }
      if (!hasFilms) continue;

      const unit = this.bestFilmUnit(await this.movieList(slug), titles, item.name, season, format, total, episodeTitles);
      if (!unit) continue;
      const numbers = unit.films.map((f) => f.number);
      candidates.push({
        score: unit.score + 0.5 * showFit,
        evidence: unit.evidence,
        film: true,
        slug,
        why: `${slug} film ${numbers.join("+")} (${unit.why})`,
        build: (title: string) => this.makeResult(item, dub, { movie: numbers, title: title || this.filmName(item, unit.films) }),
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    for (const c of candidates.slice(0, 5)) {
      console.log("aniworld match: " + c.score.toFixed(2) + (c.evidence ? " " : " (guess) ") + c.why);
    }
    if (candidates.length === 0) return [];
    if (!filmFormat && !candidates[0].evidence) {
      // An ONA that fits no film entry is usually a normal series. But if the
      // title names a season ("Season 5 OVA") and that season's episode count
      // is far off the media's (25 vs 2), the season is wrong; keep the best
      // film guess instead.
      const top = candidates[0];
      if (!top.film || !season || !total || (await this.seasonFits(top.slug, season, total))) {
        console.log("aniworld match: no film entry fits, treating it as a series");
        return [];
      }
      console.log("aniworld match: staffel-" + season + " doesn't have " + total + " episodes, keeping the best film guess");
    }
    return candidates.map((c, i) => c.build(i === 0 ? queryText : ""));
  }

  /**
   * The entry, or run of consecutive entries, that best fits the media.
   *
   * Every entry alone, every run of `total` consecutive entries (Seanime
   * sometimes bundles AniWorld entries into one media), and every run of
   * entries that fit by title or season is scored on:
   *   episodes (x3) entry k's title vs the title of the media's episode k
   *                (from ani.zip, the same titles Seanime shows), 0..1 each
   *   title  (x2)  how well the entry titles fit the media titles (0..1 each)
   *   season       +1 per entry tagged with the media's season, -1 if another
   *   kind         +0.3 per entry whose tag fits the format, -0.3 if it doesn't
   *   size         +0.5 if the run has as many entries as the media has episodes,
 *                -0.4 per entry too many or too few
   *   recency      a hair for newer entries, to break ties
   */
  bestFilmUnit(
    films: Film[],
    titles: string[],
    showName: string,
    season: number,
    format: string,
    total: number,
    episodeTitles: string[][] = []
  ): { films: Film[]; score: number; evidence: boolean; why: string } | null {
    if (films.length === 0) return null;
    const fits = films.map((f) => Math.max(this.titleFit(f.title, titles, showName), this.titleFit(f.alt, titles, showName)));
    // Fit of entry i as the media's episode k (0-based), against that episode's titles.
    const episodeFit = (i: number, k: number): number => {
      const names = episodeTitles[k];
      if (!names || names.length === 0) return 0;
      return Math.max(this.titleFit(films[i].title, names, showName), this.titleFit(films[i].alt, names, showName));
    };
    const episodeFits = films.map((_f, i) => episodeTitles.map((_t, k) => episodeFit(i, k)));
    const kind = this.kindTags(format);
    const newest = films[films.length - 1].number || 1;

    const units: number[][] = [];
    const seen: { [key: string]: boolean } = {};
    const add = (from: number, to: number) => {
      const key = from + "-" + to;
      if (to < from || seen[key]) return;
      for (let i = from + 1; i <= to; i++) if (films[i].number !== films[i - 1].number + 1) return;
      seen[key] = true;
      const unit: number[] = [];
      for (let i = from; i <= to; i++) unit.push(i);
      units.push(unit);
    };
    const runsWhere = (ok: (i: number) => boolean) => {
      let start = -1;
      for (let i = 0; i <= films.length; i++) {
        if (i < films.length && ok(i)) {
          if (start < 0) start = i;
        } else {
          if (start >= 0 && i - 1 > start) add(start, i - 1);
          start = -1;
        }
      }
    };

    for (let i = 0; i < films.length; i++) add(i, i);
    if (total > 1) for (let i = 0; i + total <= films.length; i++) add(i, i + total - 1);
    runsWhere((i) => fits[i] > 0);
    if (season) runsWhere((i) => films[i].season === season);
    // Runs that start at the entry fitting episode 1.
    if (total > 1 && episodeTitles.length > 0) {
      for (let i = 0; i + total <= films.length; i++) if (episodeFits[i][0] > 0) add(i, i + total - 1);
    }

    let best: { films: Film[]; score: number; evidence: boolean; why: string } | null = null;
    for (const unit of units) {
      const n = unit.length;
      const mean = (f: (i: number) => number) => unit.reduce((sum, i) => sum + f(i), 0) / n;
      const title = mean((i) => fits[i]);
      const episodes = episodeTitles.length > 0 ? unit.reduce((sum, i, k) => sum + (episodeFits[i][k] || 0), 0) / n : 0;
      const seasonScore = season ? mean((i) => (films[i].season === season ? 1 : films[i].season > 0 ? -1 : 0)) : 0;
      const kindScore = kind.length
        ? mean((i) => (!films[i].tag ? 0 : kind.indexOf(films[i].tag.toLowerCase()) !== -1 ? 0.3 : -0.3))
        : 0;
      const size = total > 0 ? (n === total ? 0.5 : -0.4 * Math.min(Math.abs(n - total), 3)) : n === 1 ? 0.2 : -0.2;
      const recency = (0.05 * films[unit[n - 1]].number) / newest;
      const score = 3 * episodes + 2 * title + seasonScore + kindScore + size + recency;
      if (!best || score > best.score) {
        best = {
          films: unit.map((i) => films[i]),
          score,
          evidence: episodes > 0 || title > 0 || seasonScore > 0,
          why: `episodes ${episodes.toFixed(2)}, title ${title.toFixed(2)}, season ${seasonScore.toFixed(1)}, kind ${kindScore.toFixed(1)}, size ${n}/${total || "?"}`,
        };
      }
    }
    return best;
  }

  /**
   * The media's episode titles from ani.zip, the source Seanime itself uses
   * for episode names: index k holds episode k+1's English and romaji titles.
   * [] if unavailable; generic names like "Episode 3" are left out.
   */
  async episodeTitles(media: any, total: number): Promise<string[][]> {
    const id = media && media.id ? String(media.id) : "";
    if (!id) return [];
    if (this.episodeTitleCache[id]) return this.episodeTitleCache[id];

    let data: any = null;
    try {
      const res = await fetch(`https://api.ani.zip/v1/episodes?anilist_id=${id}`, { headers: { "Accept": "application/json" } });
      const text = await res.text();
      if (res.ok && text && text.trim().startsWith("{")) data = JSON.parse(text);
    } catch (e) {
      data = null;
    }

    const list: string[][] = [];
    const episodes = data && data.episodes ? data.episodes : {};
    const count = Math.min(total > 0 ? total : Number(data && data.episodeCount) || 0, 60);
    for (let k = 1; k <= count; k++) {
      const ep = episodes[String(k)];
      const names: string[] = [];
      if (ep && ep.title) {
        for (const key of ["en", "x-jat"]) {
          // ani.zip prefixes some titles: "Extra: The Tragedy of M?"
          const name = String(ep.title[key] || "")
            .replace(/^(?:extra|bonus|special|ova|oad)\s*\d*\s*[:\-–]\s*/i, "")
            .replace(/`/g, "'")
            .trim();
          if (name && !/^(?:episode|ep\.?|ova|oad|special|movie|film)\s*\d*$/i.test(name) && names.indexOf(name) === -1) names.push(name);
        }
      }
      list.push(names);
    }

    // Keep it only if at least one episode has a usable title.
    const useful = list.some((names) => names.length > 0) ? list : [];
    console.log("aniworld match: episode titles for AniList " + id + ": " + (useful.length ? JSON.stringify(useful.map((n) => n[0] || "")) : "none"));
    this.episodeTitleCache[id] = useful;
    return useful;
  }

  /** Whether a show's season has about as many episodes as the media. */
  async seasonFits(slug: string, season: number, total: number): Promise<boolean> {
    const count = await this.episodeCount(slug, season);
    return count > 0 && Math.abs(count - total) <= Math.max(1, Math.round(total * 0.1));
  }

  /** AniList format -> the AniWorld tags that fit it. */
  kindTags(format: string): string[] {
    const kinds: { [k: string]: string[] } = {
      MOVIE: ["movie"],
      OVA: ["ova", "special"],
      SPECIAL: ["special", "ova"],
      ONA: ["ova", "special"],
    };
    return kinds[format] || [];
  }

  // ============================================================ title words

  /**
   * Meaningful words of a title: lower case, accents folded, filler and
   * format words dropped, plus any words in `drop` (the show's own name).
   */
  titleWords(title: string, drop: string[] = []): string[] {
    const stop = [
      "the", "a", "an", "of", "and", "to", "in", "on", "at", "for", "with", "is", "as",
      "no", "wo", "ni", "wa", "ga", "de",
      "der", "die", "das", "des", "dem", "den", "und", "ein", "eine", "im", "am", "zu",
      "movie", "film", "ova", "oad", "ona", "special", "specials", "episode", "season", "staffel", "part", "teil", "cour", "tv",
    ];
    let text = String(title || "").toLowerCase();
    try {
      text = text.normalize("NFD").replace(/[̀-ͯ]/g, "");
    } catch (e) {
      // no String.normalize: compare without folding
    }
    const words: string[] = [];
    for (const w of text.replace(/ß/g, "ss").replace(/['’`]/g, "").split(/[^a-z0-9]+/)) {
      if (w && stop.indexOf(w) === -1 && drop.indexOf(w) === -1 && words.indexOf(w) === -1) words.push(w);
    }
    return words;
  }

  /**
   * How well an entry title fits the media (0, or 0.6..1), ignoring the show's
   * own name: mostly the share of the shorter title's words found in the
   * other, a little the overall overlap. "Make It! Do-or-Die Survival Training (1)"
   * fits "My Hero Academia: Make It! Do-or-Die Survival Training" almost fully.
   */
  titleFit(entry: string, titles: string[], showName: string): number {
    const drop = this.titleWords(showName);
    const own = this.titleWords(entry, drop);
    if (own.length === 0) return 0;

    let best = 0;
    for (const title of titles) {
      const other = this.titleWords(title, drop);
      if (other.length === 0) continue;
      const shared = own.filter((w: string) => other.indexOf(w) !== -1);
      if (shared.length === 0) continue;
      // One shared word is only enough when one side is that single word.
      if (shared.length === 1 && !((own.length === 1 || other.length === 1) && shared[0].length >= 3)) continue;
      const overlap = shared.length / Math.min(own.length, other.length);
      const dice = (2 * shared.length) / (own.length + other.length);
      best = Math.max(best, 0.7 * overlap + 0.3 * dice);
    }
    return best >= 0.6 ? best : 0;
  }

  /** Word overlap (Dice) between a show name and the media's best title. */
  nameFit(name: string, titles: string[]): number {
    const own = this.titleWords(name);
    let best = 0;
    for (const title of titles) {
      const other = this.titleWords(title);
      if (own.length === 0 || other.length === 0) continue;
      const shared = own.filter((w: string) => other.indexOf(w) !== -1).length;
      best = Math.max(best, (2 * shared) / (own.length + other.length));
    }
    return best;
  }

  /** True when one of the media's titles is exactly the show's name (season words aside). */
  sameName(name: string, titles: string[]): boolean {
    const own = this.titleWords(name);
    if (own.length === 0) return false;
    return titles.some((title: string) => {
      const other = this.titleWords(this.stripSeasonMarkers(title));
      return other.length === own.length && own.every((w: string) => other.indexOf(w) !== -1);
    });
  }

  // ========================================================== film results

  /** "Show: Title A + Title B" for a film result that is not the pick. */
  filmName(item: any, films: Film[]): string {
    return item.name + ": " + films.map((f) => f.title || f.alt || "Film " + f.number).join(" + ");
  }

  /** A movie/OVA as a manual search entry: "Show - Title (OVA 4)". */
  movieResult(item: any, film: Film, dub: boolean): SearchResult {
    const label = `${film.tag || "Film"} ${film.number}`;
    const name = film.title || film.alt;
    const title = name ? `${item.name} - ${name} (${label})` : `${item.name} (${label})`;
    return this.makeResult(item, dub, { movie: film.number, title });
  }

  decodeEntities(text: string): string {
    return text
      .replace(/&amp;/g, "&")
      .replace(/&#0?39;|&apos;|&rsquo;/g, "'")
      .replace(/&quot;/g, '"');
  }

  /** Best-effort title of one movie/OVA ("" when it can't be read). */
  async movieTitle(slug: string, k: number): Promise<string> {
    const page = await this.fetchText(this.episodeUrl(slug, 0, k));
    const h1 = page.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (!h1) return "";

    // Some pages put the title inside the heading ("... · Episode 2 Choker Game"),
    // others in the first text after it.
    const headingText = h1[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const inHeading = headingText.match(/Episode\s+\d+\s+(.+)$/i);
    const afterHeading = page
      .slice((h1.index || 0) + h1[0].length)
      .match(/^\s*(?:<[^>]+>\s*)*([^<\s][^<]*)/);
    const raw = inHeading ? inHeading[1] : afterHeading ? afterHeading[1] : "";
    if (!raw) return "";

    const title = this.decodeEntities(raw)
      .replace(/\s+/g, " ")
      .replace(/\s*\[(?:Movie|OVA|Special)\]\s*$/i, "")
      .trim();
    if (title.length < 2 || title.length > 200 || /staffel|episode/i.test(title)) return "";
    // Page furniture that can follow the heading is not a title.
    if (/^(hoster|audio|deutsch|englisch|japanisch|untertitel|synchron|sprache)\b/i.test(title)) return "";
    return title;
  }

  /** The AniWorld season whose episode count equals `total` (0 if none). */
  async seasonByEpisodeCount(slug: string, total: number): Promise<number> {
    const seasons = (await this.seasonNumbers(slug)).filter((n: number) => n > 0);
    if (seasons.length < 2) return 0;

    for (const n of seasons) {
      const count = await this.episodeCount(slug, n);
      console.log("aniworld search: " + slug + " staffel-" + n + " has " + count + " episodes (media has " + total + ")");
      if (count === total) return n;
    }
    return 0;
  }

  /** Build one search result; the id encodes season/movie/dub for findEpisodes. */
  makeResult(item: any, dub: boolean, opts: { season?: number; movie?: number | number[]; title?: string }): SearchResult {
    let id = this.slugOf(item);
    let url = `${this.base}${item.url}`;
    const movies = Array.isArray(opts.movie) ? opts.movie : opts.movie ? [opts.movie] : [];
    if (movies.length > 0) {
      // "movie:4" for one entry, "movie:4-5" for a run of consecutive entries
      id += `|movie:${movies.length > 1 ? `${movies[0]}-${movies[movies.length - 1]}` : movies[0]}`;
      url += `/staffel-0/episode-${movies[0]}`;
    } else if (opts.season) {
      id += `|season:${opts.season}`;
      url += `/staffel-${opts.season}`;
    }
    if (dub) id += "|dub";
    return { id, title: opts.title || item.name, url, subOrDub: dub ? "dub" : "sub" };
  }

  slugOf(item: any): string {
    return String(item.url).replace("/anime/", "");
  }

  // ========================================================= season detection

  /**
   * Season number found in a title, or 0 if there is no marker.
   * Handles "Season 2", "2nd Season", "Second Season", "S2" and trailing "II".."VI".
   */
  detectSeason(title: string): number {
    const t = String(title || "");
    let m =
      t.match(/season\s*(\d+)/i) ||
      t.match(/(\d+)(?:st|nd|rd|th)\s+season/i) ||
      t.match(/\sS(\d{1,2})\s*$/);
    if (m) return parseInt(m[1], 10);

    const words: { [k: string]: number } = { second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6 };
    m = t.match(/\b(second|third|fourth|fifth|sixth)\s+season\b/i);
    if (m) return words[m[1].toLowerCase()];

    const roman: { [k: string]: number } = { II: 2, III: 3, IV: 4, V: 5, VI: 6 };
    m = t.match(/\s(II|III|IV|V|VI)\s*$/);
    if (m) return roman[m[1]];

    return 0;
  }

  /** Removes the season marker so the site search finds the base show. */
  stripSeasonMarkers(title: string): string {
    return String(title || "")
      .replace(/\s*season\s*\d+/i, "")
      .replace(/\s*\d+(?:st|nd|rd|th)\s+season/i, "")
      .replace(/\s*\b(?:second|third|fourth|fifth|sixth)\s+season\b/i, "")
      .replace(/\sS\d{1,2}\s*$/, "")
      .replace(/\s(?:II|III|IV|V|VI)\s*$/, "")
      .trim();
  }

  // ============================================================== site lookups

  /** Season numbers AniWorld lists for a show, ascending. 0 = the "Filme" tab. */
  async seasonNumbers(slug: string): Promise<number[]> {
    const page = await this.fetchText(`${this.base}/anime/${slug}`);
    const re = new RegExp(`/anime/${this.escapeRegExp(slug)}/staffel-(\\d+)`, "gi");

    const nums: number[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(page)) !== null) {
      const n = parseInt(m[1], 10);
      if (nums.indexOf(n) === -1) nums.push(n);
    }
    return nums.sort((a, b) => a - b);
  }

  /** Number of distinct episodes on one season page. */
  async episodeCount(slug: string, season: number): Promise<number> {
    const page = await this.fetchText(`${this.base}/anime/${slug}/staffel-${season}`);
    return this.episodeNumbers(slug, season, page).length;
  }

  /** Distinct episode numbers linked from a season page, ascending. */
  episodeNumbers(slug: string, season: number, html: string): number[] {
    const re = new RegExp(`/anime/${this.escapeRegExp(slug)}/staffel-${season}/episode-(\\d+)`, "gi");

    const numbers: number[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const n = parseInt(m[1], 10);
      if (numbers.indexOf(n) === -1) numbers.push(n);
    }
    return numbers.sort((a, b) => a - b);
  }

  /** GET a page of the site; "" if the request fails. */
  async fetchText(url: string): Promise<string> {
    try {
      const res = await fetch(url, { headers: { "Referer": `${this.base}/` } });
      return await res.text();
    } catch (e) {
      console.log("aniworld: request failed for " + url);
      return "";
    }
  }

  episodeUrl(slug: string, season: number, episode: number): string {
    return `${this.base}/anime/${slug}/staffel-${season}/episode-${episode}`;
  }

  escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // =============================================================== episodes

  async findEpisodes(id: string): Promise<EpisodeDetails[]> {
    const { slug, dub, season, movies, legacyMovie } = this.parseId(id);
    const dubSuffix = dub ? "|dub" : "";

    // Movie/OVA entries from the "Filme" tab: one episode each, numbered 1..N.
    if (movies.length > 0) {
      return movies.map((k: number, i: number) => ({
        id: `${slug}/staffel-0/episode-${k}${dubSuffix}`,
        title: movies.length > 1 ? `Episode ${i + 1} (Film ${k})` : `Film ${k}`,
        number: i + 1,
        url: this.episodeUrl(slug, 0, k),
      }));
    }

    // (An old id without a movie index lists the whole "Filme" tab.)
    const staffel = legacyMovie ? 0 : season;
    const url = `${this.base}/anime/${slug}/staffel-${staffel}`;
    console.log("aniworld episodes: id=" + JSON.stringify(id) + " -> fetching " + url);

    const res = await fetch(url, { headers: { "Referer": `${this.base}/` } });
    const html = await res.text();
    if (!res.ok || !html) {
      console.log("aniworld episodes: status " + res.status + " at " + url);
      return [];
    }

    const numbers = this.episodeNumbers(slug, staffel, html);
    if (numbers.length === 0) {
      console.log("aniworld episodes: no episode links found at " + url);
    }

    return numbers.map((n: number) => ({
      id: `${slug}/staffel-${staffel}/episode-${n}${dubSuffix}`,
      title: `Episode ${n}`,
      number: n,
      url: this.episodeUrl(slug, staffel, n),
    }));
  }

  /** "4" -> [4], "4-5" -> [4, 5]. */
  parseRange(text: string): number[] {
    const [a, b] = String(text).split("-").map((n: string) => parseInt(n, 10));
    const start = a || 1;
    const end = b && b >= start ? Math.min(b, start + 49) : start;
    const out: number[] = [];
    for (let n = start; n <= end; n++) out.push(n);
    return out;
  }

  /** Split an id made by makeResult() back into its parts. */
  parseId(id: string): { slug: string; dub: boolean; season: number; movies: number[]; legacyMovie: boolean } {
    const parts = id.split("|");
    const seasonPart = parts.find((p: string) => p.startsWith("season:"));
    const moviePart = parts.find((p: string) => p.startsWith("movie:"));
    return {
      slug: parts[0],
      dub: parts.indexOf("dub") !== -1,
      season: seasonPart ? parseInt(seasonPart.split(":")[1], 10) || 1 : 1,
      movies: moviePart ? this.parseRange(moviePart.split(":")[1]) : [],
      legacyMovie: parts.indexOf("movie") !== -1,
    };
  }

  // ================================================================= servers

  async findEpisodeServer(episode: EpisodeDetails, server: string): Promise<EpisodeServer> {
    const wanted = String(server || "VidMoly").toLowerCase();
    if (wanted !== "voe" && wanted !== "vidmoly") {
      throw new Error("Server " + server + " is not supported.");
    }

    const pageRes = await fetch(episode.url, {
      headers: { "User-Agent": this.userAgent, "Referer": `${this.base}/` },
    });
    const page = await pageRes.text();
    if (!pageRes.ok || !page) {
      throw new Error("AniWorld episode page failed, status " + pageRes.status);
    }

    const buttons = this.parseHosterButtons(page);
    console.log(
      "aniworld: found " + buttons.length + " hoster button(s): " +
        buttons.map((b) => b.host + "[" + b.label + "]").join(", ")
    );

    const candidates = buttons.filter((b) => b.host.toLowerCase() === wanted);
    if (candidates.length === 0) {
      throw new Error("No " + wanted + " link found for this episode.");
    }

    // Prefer the dub or sub button the user asked for, else take the first.
    const wantDub = episode.id.indexOf("|dub") !== -1;
    const isDubLabel = (label: string) => /synchron/i.test(label);
    const pick =
      candidates.find((b) => (wantDub ? isDubLabel(b.label) : !isDubLabel(b.label))) || candidates[0];
    console.log("aniworld: using " + wanted + " [" + pick.label + "]");

    const target = pick.path.indexOf("http") === 0 ? pick.path : this.base + pick.path;
    return wanted === "voe"
      ? this.resolveVoe(target, episode.url)
      : this.resolveVidmoly(target, episode.url);
  }

  /** The hoster buttons (VOE, VidMoly, ...) of an episode page. */
  parseHosterButtons(page: string): { path: string; host: string; label: string }[] {
    const attr = (tag: string, name: string): string => {
      const m = tag.match(new RegExp(name + '="([^"]*)"'));
      return m ? m[1].replace(/&amp;/g, "&") : "";
    };

    return (page.match(/<button[^>]*data-play-url="[^"]+"[^>]*>/g) || []).map((tag: string) => ({
      path: attr(tag, "data-play-url"),
      host: attr(tag, "data-provider-name"),
      label: attr(tag, "data-language-label"),
    }));
  }

  // ---------------------------------------------------------------- VidMoly

  async resolveVidmoly(target: string, referer: string): Promise<EpisodeServer> {
    const res = await fetch(target, { headers: { "User-Agent": this.userAgent, "Referer": referer } });
    const html = await res.text();
    if (!html) throw new Error("Empty Vidmoly response, status " + res.status);

    const m =
      html.match(/file\s*:\s*['"](https?:\/\/[^'"]+\.m3u8[^'"]*)['"]/i) ||
      html.match(/https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/i);
    if (!m) {
      console.log("aniworld: no m3u8 in hoster page, status " + res.status + ": " + html.slice(0, 300));
      throw new Error("Could not find a stream URL in the Vidmoly page.");
    }

    return {
      server: "VidMoly",
      headers: { "Referer": "https://vidmoly.net/", "User-Agent": this.userAgent },
      videoSources: [{ url: (m[1] || m[0]).replace(/\\\//g, "/"), type: "m3u8", quality: "auto", subtitles: [] }],
    };
  }

  // -------------------------------------------------------------------- VOE

  async resolveVoe(target: string, referer: string): Promise<EpisodeServer> {
    const headers = (ref: string) => ({
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "User-Agent": this.userAgent,
      "Referer": ref,
    });

    // AniWorld's play-url leads to a VOE domain (domains rotate).
    const first = await fetch(target, { headers: headers(referer) });
    console.log("aniworld: VOE step 1 status " + first.status + ", final url " + ((first as any).url || "(unknown)"));
    if (!first.ok) throw new Error("VOE request failed, status " + first.status);
    let html = await first.text();
    let finalUrl: string = (first as any).url || target;

    // VOE sometimes answers with a tiny page that redirects via JS. Follow it
    // (at most twice) until the JSON payload shows up.
    for (let hop = 0; hop < 2 && !this.voePayloadRe.test(html); hop++) {
      const next = this.findJsRedirect(html);
      if (!next) break;
      console.log("aniworld: following VOE JS redirect to " + next.split("?")[0]);
      const res = await fetch(next, { headers: headers(finalUrl) });
      if (!res.ok) throw new Error("VOE redirect request failed, status " + res.status);
      html = await res.text();
      finalUrl = (res as any).url || next;
    }

    const sources = this.extractVoeSources(html);
    if (sources.length === 0) throw new Error("VOE stream data could not be decoded.");
    console.log("aniworld: VOE decoded " + sources.length + " source(s), type " + sources[0].type);

    return {
      server: "VOE",
      headers: { "Referer": finalUrl, "User-Agent": this.userAgent },
      videoSources: sources,
    };
  }

  /** Destination of a `location = "..."`, `location.replace("...")` style redirect, or "". */
  findJsRedirect(html: string): string {
    const m =
      html.match(/(?:window\.)?location(?:\.href)?\s*=\s*(["'])(https?:\/\/[^"']+)\1/i) ||
      html.match(/location\.(?:replace|assign)\(\s*(["'])(https?:\/\/[^"']+)\1\s*\)/i);
    return m ? m[2] : "";
  }

  extractVoeSources(html: string): VideoSource[] {
    const blob = html.match(this.voePayloadRe);
    if (!blob) {
      console.log("aniworld: VOE payload not found (page length " + html.length + "): " + html.slice(0, 3000));
      throw new Error("VOE application/json payload not found.");
    }

    const parsed = JSON.parse(blob[1].trim());
    const packed = Array.isArray(parsed) ? parsed[0] : parsed;
    if (typeof packed !== "string" || !packed) {
      throw new Error("VOE payload was empty or had an unexpected format.");
    }

    const info = JSON.parse(this.unpackVoe(packed));
    if (typeof info?.source === "string" && info.source) {
      return [{ url: info.source, type: "m3u8", quality: "auto", subtitles: [] }];
    }
    if (typeof info?.direct_access_url === "string" && info.direct_access_url) {
      return [{ url: info.direct_access_url, type: "mp4", quality: "auto", subtitles: [] }];
    }
    return [];
  }

  /**
   * Decodes VOE's packed payload (the scheme changes every few months, so this
   * is the first place to look if VOE stops working):
   * ROT13 -> strip junk markers -> base64 -> reverse with -3 char shift -> base64 -> JSON
   */
  unpackVoe(packed: string): string {
    let text = String(packed).replace(/[a-zA-Z]/g, (ch: string) => {
      const base = ch <= "Z" ? 65 : 97;
      return String.fromCharCode(((ch.charCodeAt(0) - base + 13) % 26) + base);
    });

    for (const marker of ["@$", "^^", "~@", "%?", "*~", "!!", "#&"]) {
      text = text.split(marker).join("");
    }

    const shifted = CryptoJS.enc.Latin1.stringify(CryptoJS.enc.Base64.parse(this.padBase64(text)));
    let reversed = "";
    for (let i = shifted.length - 1; i >= 0; i--) {
      reversed += String.fromCharCode(shifted.charCodeAt(i) - 3);
    }
    return CryptoJS.enc.Utf8.stringify(CryptoJS.enc.Base64.parse(this.padBase64(reversed)));
  }

  /** URL-safe base64 -> standard base64 with padding. */
  padBase64(value: string): string {
    const standard = String(value).replace(/-/g, "+").replace(/_/g, "/");
    return standard + "===".slice((standard.length + 3) % 4);
  }
}
