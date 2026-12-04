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
 *   ... plus "|dub" for the German dub
 */
class Provider {
  base: string = "https://aniworld.to";
  userAgent: string =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

  // Expanding a show into seasons/movies costs extra requests, so only the
  // first few search results get that treatment.
  manualLookupLimit: number = 5;
  autoLookupLimit: number = 3;
  maxMovies: number = 15;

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
    const media: any = (query as any).media;
    const dub = !!query.dub;

    // Every title Seanime knows for this media: the season marker ("II",
    // "2nd Season", ...) is often only in one of them. A manual search has no
    // media, so then only the typed text is available.
    const titles = this.collectTitles(query.query, media);
    const season = this.firstSeason(titles);

    // Movies and OVAs live under "staffel-0" (the "Filme" tab) on AniWorld.
    const format = media && media.format ? String(media.format).toUpperCase() : "";
    const isMovieMedia =
      /\bmovie\b/i.test(query.query) || format === "MOVIE" || format === "OVA" || format === "SPECIAL" || format === "ONA";

    const term = this.stripSeasonMarkers(query.query).replace(/\bmovie\b/i, "").trim() || query.query;

    console.log("aniworld search: titles seen=" + JSON.stringify(titles));
    console.log(
      "aniworld search: query=" + JSON.stringify(query.query) + " -> term=" + JSON.stringify(term) +
        ", detected season=" + (season || "none") + ", movie/ova=" + isMovieMedia + ", dub=" + dub
    );

    const shows = await this.findShows(term, isMovieMedia);
    const single = (item: any) => this.makeResult(item, dub, season ? { season } : {});

    // Manual search: Seanime sends no media info and the text has no season
    // marker, so every result would map to season 1. Offer one entry per
    // season plus one per movie/OVA instead.
    if (!season && titles.length === 1) {
      return this.expandShows(shows, this.manualLookupLimit, single, (item, slug) =>
        this.manualEntries(item, slug, dub, single)
      );
    }

    // Automatic match for a movie/OVA media: offer the show's films so Seanime
    // can match by title.
    if (isMovieMedia && media) {
      return this.expandShows(shows, this.autoLookupLimit, single, async (item, slug) => {
        const nums = await this.seasonNumbers(slug);
        if (nums.indexOf(0) === -1) return [single(item)];
        const list = await this.movieList(slug);
        let movies = this.pickMovies(list, titles, format, item.name);
        let matched = this.hasTitleMatch(list, titles, item.name);

        // "My Hero Academia Season 5 OVA": no shared words with the entries, but
        // AniWorld tags them with their season ("[OVA1 S5 E26]").
        if (!matched && season) {
          const kind = this.kindTags(format);
          const inSeason = list.filter(
            (m) => m.season === season && (m.tag === "" || kind.indexOf(m.tag.toLowerCase()) !== -1)
          );
          if (inSeason.length > 0) {
            movies = inSeason;
            matched = true;
          }
        }

        // A media with a season number that matches no film entry (an ONA
        // series, say) is a normal season; an ONA without one is too.
        if (!matched && (season || format === "ONA")) return [single(item)];

        // Seanime sometimes bundles several AniWorld entries into one media
        // (e.g. "BONUS STAGE" = OVA 4 + OVA 5, "Do-or-Die Training" = (1) + (2)).
        // With N > 1 episodes: group the N consecutive matching entries, or, if
        // no title matched, offer runs of N same-kind entries, newest first.
        const total = media.episodeCount ? Number(media.episodeCount) : 0;
        if (total > 1) {
          const runs = matched
            ? this.groupRuns(movies, Math.min(total, movies.length))
            : this.groupRuns(movies, total);
          if (runs.length > 0) {
            const name = media.englishTitle || media.romajiTitle || query.query;
            return runs.map((run) => this.makeResult(item, dub, { movie: run.map((m) => m.number), title: name }));
          }
        }
        return movies.map((movie) => this.movieResult(item, movie, dub, false));
      });
    }

    // Automatic match without any season marker (e.g. "...: The Final Season"):
    // pick the AniWorld season whose episode count equals the media's.
    const episodeTotal = media && media.episodeCount ? Number(media.episodeCount) : 0;
    if (!season && episodeTotal > 1 && !isMovieMedia) {
      return this.expandShows(shows, this.autoLookupLimit, single, async (item, slug) => {
        const chosen = await this.seasonByEpisodeCount(slug, episodeTotal);
        return [chosen > 1 ? this.makeResult(item, dub, { season: chosen }) : single(item)];
      });
    }

    return shows.map(single);
  }

  /** The typed query plus every title of the media. */
  collectTitles(text: string, media: any): string[] {
    const titles: string[] = [text];
    if (media) {
      if (media.englishTitle) titles.push(media.englishTitle);
      if (media.romajiTitle) titles.push(media.romajiTitle);
      if (Array.isArray(media.synonyms)) {
        for (const synonym of media.synonyms) if (synonym) titles.push(synonym);
      }
    }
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
  async findShows(term: string, isMovieMedia: boolean): Promise<any[]> {
    const shows = await this.suggestShows(term);
    if (shows.length > 0 || !isMovieMedia) return shows;

    // Shorter forms of the title, most specific first: up to the first ":" or
    // "-", up to the first ":", then the first three words.
    const candidates = [
      term.split(/\s*[:\-–]\s*/)[0],
      term.split(/\s*:\s*/)[0],
      term.split(/\s+/).slice(0, 3).join(" "),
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
      for (const movie of await this.movieList(slug)) results.push(this.movieResult(item, movie, dub, true));
    }
    return results;
  }

  /**
   * Movies/OVAs on a show's "Filme" tab, in page order. The table shows each
   * entry's original title with a "[Movie]" / "[OVA]" tag, and that title is
   * what AniList's English title corresponds to (the bold one is German).
   */
  async movieList(slug: string): Promise<{ number: number; title: string; tag: string; season: number }[]> {
    const page = await this.fetchText(`${this.base}/anime/${slug}/staffel-0`);
    const numbers = this.episodeNumbers(slug, 0, page).slice(0, this.maxMovies);

    // Read the table rows (number, German title, original title + tag). Some
    // rows have no tag at all, so this goes by row, not by tag. If the rows
    // can't be read, fall back to tagged titles, then to each entry's page.
    const rows = this.tableRows(page, numbers);
    const labels = rows ? [] : this.taggedTitles(page);
    const useLabels = !rows && labels.length === numbers.length;
    const titles = await Promise.all(
      numbers.map((n: number, i: number) =>
        rows ? Promise.resolve(rows[i].title) : useLabels ? Promise.resolve(labels[i].title) : this.movieTitle(slug, n)
      )
    );

    const movies = numbers.map((n: number, i: number) => ({
      number: n,
      title: titles[i],
      tag: rows ? rows[i].tag : useLabels ? labels[i].tag : "",
      season: rows ? rows[i].season : 0,
    }));
    console.log(
      "aniworld search: " + slug + " has " + movies.length + " movie/OVA entries: " +
        JSON.stringify(movies.map((m) => (m.tag ? "[" + m.tag + "] " : "") + m.title))
    );
    return movies;
  }

  /**
   * One {title, tag} per entry number, read from the table rows: after each
   * row's number come the (German) title and then the original title, e.g.
   * "Veldora's diary [Episode 24.5] [OVA]". Returns null if any row is missing.
   */
  tableRows(html: string, numbers: number[]): { title: string; tag: string; season: number }[] | null {
    const nodes = html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .split(/<[^>]+>/)
      .map((text: string) => this.decodeEntities(text).replace(/\s+/g, " ").trim())
      .filter((text: string) => text.length > 0);

    let cursor = nodes.findIndex((t: string) => /^titel$/i.test(t));
    if (cursor < 0) cursor = 0;
    const junk = /^(hoster|dub|sub|titel|sprache|wo anschauen|#)$/i;
    const rows: { title: string; tag: string; season: number }[] = [];
    for (const n of numbers) {
      let i = -1;
      for (let j = cursor; j < nodes.length - 1; j++) {
        if (nodes[j] === String(n)) { i = j; break; }
      }
      if (i < 0) return null;

      // Text of this row: everything up to the next row's number. A row has a
      // German title and an original title, but some rows only have the latter.
      const texts: string[] = [];
      for (let j = i + 1; j < nodes.length && j <= i + 5; j++) {
        if (nodes[j] === String(n + 1) || /^\d+$/.test(nodes[j])) break;
        if (!junk.test(nodes[j])) texts.push(nodes[j]);
      }
      if (texts.length === 0) return null;
      const original = texts.length >= 2 ? texts[1] : texts[0];

      const tagMatch = original.match(/\[(Movie|OVA|Special)\d*[^\]]*\]\s*$/i);
      const tag = tagMatch ? (tagMatch[1].toUpperCase() === "OVA" ? "OVA" : tagMatch[1].charAt(0).toUpperCase() + tagMatch[1].slice(1).toLowerCase()) : "";
      const title = original
        .replace(/\s*\[(?:Movie|OVA|Special)\d*[^\]]*\]\s*$/i, "")
        .replace(/\s*\[(?:Episode\s*[\d.]+|S\d+E[\d.]+)\]\s*$/i, "")
        .trim();
      const seasonMatch = original.match(/\bS(\d{1,2})\s*E\d/i);
      rows.push({ title, tag, season: seasonMatch ? parseInt(seasonMatch[1], 10) : 0 });
      cursor = i + 1;
    }
    return rows;
  }

  /**
   * Titles that end in a "[Movie]", "[OVA]" or "[Special]" tag, in page order.
   * Works on the page's text nodes, so it doesn't depend on the markup.
   */
  taggedTitles(html: string): { title: string; tag: string }[] {
    const nodes = html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .split(/<[^>]+>/)
      .map((text: string) => this.decodeEntities(text).replace(/\s+/g, " ").trim())
      .filter((text: string) => text.length > 0);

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

  /** Words that carry no meaning for matching titles. */
  titleWords(title: string, drop: string[] = []): string[] {
    const stop = ["the", "a", "an", "of", "and", "movie", "film", "ova", "oad", "ona", "special", "part", "episode", "no", "wo", "ni", "wa", "ga", "to"];
    return String(title || "")
      .toLowerCase()
      .replace(/['’`]/g, "")
      .split(/[^a-z0-9]+/)
      .filter((w: string) => w.length > 0 && stop.indexOf(w) === -1 && drop.indexOf(w) === -1);
  }

  /**
   * How well an entry's title fits one of the media's titles (0..1): the share
   * of the shorter title's words found in the other, ignoring the show's own
   * name. "Make It! Do-or-Die Survival Training (1)" fits
   * "My Hero Academia: Make It! Do-or-Die Survival Training" fully.
   */
  titleScore(entry: string, titles: string[], showName: string): number {
    const drop = this.titleWords(showName);
    const own = this.titleWords(entry, drop);
    if (own.length === 0) return 0;
    let best = 0;
    for (const title of titles) {
      const other = this.titleWords(title, drop);
      if (other.length === 0) continue;
      const shared = own.filter((w: string) => other.indexOf(w) !== -1).length;
      const enough = shared >= 2 || (shared === 1 && (own.length === 1 || other.length === 1) && own.join("").length >= 3);
      if (!enough) continue;
      best = Math.max(best, shared / Math.min(own.length, other.length));
    }
    return best >= 0.75 ? best : 0;
  }

  /** Entries whose title fits the media (best fits only; same kind preferred). */
  titleMatches(
    movies: { number: number; title: string; tag: string }[],
    titles: string[],
    format: string,
    showName = ""
  ): { number: number; title: string; tag: string }[] {
    const scored = movies.map((m) => ({ m, score: this.titleScore(m.title, titles, showName) })).filter((x) => x.score > 0);
    if (scored.length === 0) return [];
    const kind = this.kindTags(format);
    const sameKind = scored.filter((x) => kind.indexOf(x.m.tag.toLowerCase()) !== -1);
    const pool = sameKind.length > 0 ? sameKind : scored;
    const top = Math.max(...pool.map((x) => x.score));
    return pool.filter((x) => x.score >= top - 0.2).map((x) => x.m);
  }

  /** AniList format -> the AniWorld tags it corresponds to. */
  kindTags(format: string): string[] {
    const kinds: { [k: string]: string[] } = {
      MOVIE: ["movie"],
      OVA: ["ova", "special"],
      SPECIAL: ["special", "ova"],
      ONA: ["ova", "special"],
    };
    return kinds[format] || [];
  }

  /**
   * Narrow a show's movies/OVAs down to the ones Seanime means: entries whose
   * title fits, else the entries of the same kind, else all of them.
   */
  pickMovies(
    movies: { number: number; title: string; tag: string }[],
    titles: string[],
    format: string,
    showName = ""
  ): { number: number; title: string; tag: string }[] {
    const matches = this.titleMatches(movies, titles, format, showName);
    if (matches.length > 0) return matches;
    const kind = this.kindTags(format);
    const sameKind = movies.filter((m) => kind.indexOf(m.tag.toLowerCase()) !== -1);
    return sameKind.length > 0 ? sameKind : movies;
  }

  /** True when some entry's title fits the media. */
  hasTitleMatch(movies: { number: number; title: string; tag: string }[], titles: string[], showName = ""): boolean {
    return this.titleMatches(movies, titles, "", showName).length > 0;
  }

  /**
   * Split entries into non-overlapping runs of `size` consecutive numbers,
   * starting from the last entry (newest releases first).
   */
  groupRuns<T extends { number: number }>(movies: T[], size: number): T[][] {
    const runs: T[][] = [];
    if (size < 1) return runs;
    let end = movies.length;
    while (end - size >= 0) {
      const run = movies.slice(end - size, end);
      let consecutive = true;
      for (let i = 1; i < run.length; i++) if (run[i].number !== run[i - 1].number + 1) consecutive = false;
      if (consecutive) {
        runs.push(run);
        end -= size;
      } else {
        end -= 1;
      }
    }
    return runs;
  }

  /** A movie/OVA as a search result. */
  movieResult(item: any, movie: { number: number; title: string; tag: string }, dub: boolean, manual: boolean): SearchResult {
    const label = `${movie.tag || "Film"} ${movie.number}`;
    let title: string;
    if (manual) {
      title = movie.title ? `${item.name} - ${movie.title} (${label})` : `${item.name} (${label})`;
    } else if (!movie.title) {
      title = `${item.name} ${label}`;
    } else if (this.normalizeTitle(movie.title).indexOf(this.normalizeTitle(item.name)) !== -1) {
      title = movie.title;
    } else {
      // AniList names these "Show: Subtitle", which is what Seanime compares against.
      title = `${item.name}: ${movie.title}`;
    }
    return this.makeResult(item, dub, { movie: movie.number, title });
  }

  /** Lower-case letters and digits only, so "God’s" and "God's" compare equal. */
  normalizeTitle(title: string): string {
    return String(title || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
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
