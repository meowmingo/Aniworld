/// <reference path="./online-streaming-provider.d.ts" />
/// <reference path="./core.d.ts" />

class Provider {
  base: string = "https://aniworld.to";

  getSettings(): Settings {
    return {
      episodeServers: ["VOE", "VidMoly"],
      supportsDub: true,
    };
  }

  async search(query: SearchOptions): Promise<SearchResult[]> {
    // Collect every title Seanime knows for this media, the season marker
    // ("II", "2nd Season", ...) is often only in one of them.
    const titles: string[] = [query.query];
    const media: any = (query as any).media;
    if (media) {
      if (media.englishTitle) titles.push(media.englishTitle);
      if (media.romajiTitle) titles.push(media.romajiTitle);
      if (Array.isArray(media.synonyms)) {
        for (const s of media.synonyms) if (s) titles.push(s);
      }
    }

    let season = 0;
    for (const t of titles) {
      season = this.detectSeason(t);
      if (season) break;
    }

    const movieMatch = query.query.match(/\bmovie\b/i);
    const fmt = media && media.format ? String(media.format).toUpperCase() : "";
    // Movies and OVAs live under "staffel-0" (the "Filme" tab) on AniWorld.
    const isMovieMedia = !!movieMatch || fmt === "MOVIE" || fmt === "OVA" || fmt === "SPECIAL";

    const cleanQuery =
      this.stripSeasonMarkers(query.query).replace(/\bmovie\b/i, "").trim() || query.query;

    const suffix = (season ? `|season:${season}` : "") + (query.dub ? "|dub" : "");

    console.log("aniworld search: titles seen=" + JSON.stringify(titles));
    console.log("aniworld search: query=" + JSON.stringify(query.query) + " -> term=" + JSON.stringify(cleanQuery) + ", detected season=" + (season || "none") + ", movie/ova=" + isMovieMedia + ", id suffix=" + JSON.stringify(suffix));

    let shows: any[] = await this.suggestShows(cleanQuery);
    if (shows.length === 0 && isMovieMedia) {
      // Movie titles rarely match the show name; retry with the part before ":" or "-".
      const shortTerm = cleanQuery.split(/\s*[:\-–]\s*/)[0].trim();
      if (shortTerm && shortTerm !== cleanQuery) {
        console.log("aniworld search: no results, retrying with " + JSON.stringify(shortTerm));
        shows = await this.suggestShows(shortTerm);
      }
    }

    const subOrDub = query.dub ? "dub" : "sub";
    const single = (item: any) => ({
      id: item.url.replace("/anime/", "") + suffix,
      title: item.name,
      url: `${this.base}${item.url}`,
      subOrDub,
    });

    // A manual search in Seanime carries no media info and no season marker,
    // so every result would map to season 1. Offer one entry per season,
    // plus one per movie/OVA ("Filme" tab), instead.
    if (!season && titles.length === 1) {
      const out: any[] = [];
      for (let i = 0; i < shows.length; i++) {
        const item = shows[i];
        if (i >= 5) {
          out.push(single(item));
          continue;
        }
        const slug = item.url.replace("/anime/", "");
        const nums = await this.seasonNumbers(slug);
        const seasons = nums.filter((n: number) => n > 0);
        const hasMovies = nums.indexOf(0) !== -1;
        if (seasons.length > 1) {
          for (const n of seasons) {
            out.push({
              id: `${slug}|season:${n}` + (query.dub ? "|dub" : ""),
              title: `${item.name} (Staffel ${n})`,
              url: `${this.base}${item.url}/staffel-${n}`,
              subOrDub,
            });
          }
        } else if (seasons.length === 1 || !hasMovies) {
          out.push(single(item));
        }
        if (hasMovies) {
          const movies = await this.movieEntries(item, true, query.dub);
          for (const mv of movies) out.push(mv);
        }
      }
      return out;
    }

    // Auto flow for a movie/OVA media: offer the show's films so Seanime can
    // match by title.
    if (isMovieMedia && media && !season) {
      const out: any[] = [];
      for (let i = 0; i < shows.length; i++) {
        const item = shows[i];
        if (i >= 3) {
          out.push(single(item));
          continue;
        }
        const slug = item.url.replace("/anime/", "");
        const nums = await this.seasonNumbers(slug);
        if (nums.indexOf(0) === -1) {
          out.push(single(item));
          continue;
        }
        const movies = await this.movieEntries(item, false, query.dub);
        for (const mv of movies) out.push(mv);
      }
      return out;
    }

    // Auto flow, but no title carries a season marker (e.g. "...: The Final Season"):
    // pick the AniWorld season whose episode count equals the media's episode count.
    const epCount = media && media.episodeCount ? Number(media.episodeCount) : 0;
    if (!season && epCount > 1 && !isMovieMedia) {
      const picked: any[] = [];
      for (let i = 0; i < shows.length; i++) {
        const item = shows[i];
        if (i >= 3) {
          picked.push(single(item));
          continue;
        }
        const slug = item.url.replace("/anime/", "");
        const nums = (await this.seasonNumbers(slug)).filter((n: number) => n > 0);
        let chosen = 0;
        if (nums.length > 1) {
          for (const n of nums) {
            const c = await this.episodeCount(slug, n);
            console.log("aniworld search: " + slug + " staffel-" + n + " has " + c + " episodes (media has " + epCount + ")");
            if (c === epCount) {
              chosen = n;
              break;
            }
          }
        }
        if (chosen > 1) {
          picked.push({
            id: `${slug}|season:${chosen}` + (query.dub ? "|dub" : ""),
            title: item.name,
            url: `${this.base}${item.url}/staffel-${chosen}`,
            subOrDub,
          });
        } else {
          picked.push(single(item));
        }
      }
      return picked;
    }

    return shows.map(single);
  }

  // Raw show list from AniWorld's suggest API ([] on any failure).
  async suggestShows(term: string): Promise<any[]> {
    const url = `${this.base}/api/search/suggest?term=${encodeURIComponent(term)}`;
    const res = await fetch(url, {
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

  // One search result per movie/OVA on a show's "Filme" tab (staffel-0).
  async movieEntries(item: any, withShowName: boolean, dub: boolean): Promise<any[]> {
    const slug = item.url.replace("/anime/", "");
    const count = Math.min(await this.episodeCount(slug, 0), 15);
    const indexes: number[] = [];
    for (let k = 1; k <= count; k++) indexes.push(k);
    const names = await Promise.all(indexes.map((k: number) => this.movieTitle(slug, k)));
    console.log("aniworld search: " + slug + " has " + count + " movie/OVA entries");
    return indexes.map((k: number, i: number) => {
      const name = names[i];
      let title: string;
      if (withShowName) title = name ? `${item.name} - ${name} (Film ${k})` : `${item.name} (Film ${k})`;
      else title = name || `${item.name} Film ${k}`;
      return {
        id: `${slug}|movie:${k}` + (dub ? "|dub" : ""),
        title,
        url: `${this.base}${item.url}/staffel-0/episode-${k}`,
        subOrDub: dub ? "dub" : "sub",
      };
    });
  }

  // Best-effort title of one movie/OVA ("" when it can't be read).
  async movieTitle(slug: string, k: number): Promise<string> {
    try {
      const r = await fetch(`${this.base}/anime/${slug}/staffel-0/episode-${k}`, { headers: { "Referer": `${this.base}/` } });
      const page = await r.text();
      const m = page.match(/<h1[^>]*>[\s\S]*?<\/h1>\s*(?:<[^>]+>\s*)*([^<\s][^<]*)/i);
      if (!m) return "";
      let t = m[1]
        .replace(/&amp;/g, "&")
        .replace(/&#0?39;|&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/\s+/g, " ")
        .replace(/\s*\[(?:Movie|OVA|Special)\]\s*$/i, "")
        .trim();
      if (t.length < 2 || t.length > 200 || /staffel|episode/i.test(t)) return "";
      return t;
    } catch (e) {
      return "";
    }
  }

  // Season numbers AniWorld lists for a show, ascending. 0 = the "Filme" tab (movies/OVAs).
  async seasonNumbers(slug: string): Promise<number[]> {
    const nums: number[] = [];
    try {
      const r = await fetch(`${this.base}/anime/${slug}`, { headers: { "Referer": `${this.base}/` } });
      const page = await r.text();
      const esc = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`/anime/${esc}/staffel-(\\d+)`, "gi");
      let m: RegExpExecArray | null;
      while ((m = re.exec(page)) !== null) {
        const n = parseInt(m[1], 10);
        if (n >= 0 && nums.indexOf(n) === -1) nums.push(n);
      }
      nums.sort((a, b) => a - b);
    } catch (e) {
      console.log("aniworld search: season lookup failed for " + slug);
    }
    return nums;
  }

  // Number of distinct episodes on one AniWorld season page.
  async episodeCount(slug: string, season: number): Promise<number> {
    try {
      const r = await fetch(`${this.base}/anime/${slug}/staffel-${season}`, { headers: { "Referer": `${this.base}/` } });
      const page = await r.text();
      const esc = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`/anime/${esc}/staffel-${season}/episode-(\\d+)`, "gi");
      const seen: { [k: string]: boolean } = {};
      let count = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(page)) !== null) {
        if (!seen[m[1]]) {
          seen[m[1]] = true;
          count++;
        }
      }
      return count;
    } catch (e) {
      return 0;
    }
  }

  // Returns the season number found in a title, or 0 if there is no marker.
  // Handles: "Season 2", "2nd Season", "Second Season", "S2", trailing "II".."VI".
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

  // Removes the season marker so the site search finds the base show.
  stripSeasonMarkers(title: string): string {
    return String(title || "")
      .replace(/\s*season\s*\d+/i, "")
      .replace(/\s*\d+(?:st|nd|rd|th)\s+season/i, "")
      .replace(/\s*\b(?:second|third|fourth|fifth|sixth)\s+season\b/i, "")
      .replace(/\sS\d{1,2}\s*$/, "")
      .replace(/\s(?:II|III|IV|V|VI)\s*$/, "")
      .trim();
  }

  async findEpisodes(id: string): Promise<EpisodeDetails[]> {
    const parts = id.split("|");
    const slug = parts[0];
    const isMovie = parts.includes("movie");
    const seasonPart = parts.find((p: string) => p.startsWith("season:"));
    const isDub = parts.includes("dub");

    // A single movie/OVA from the "Filme" tab (staffel-0): Seanime expects one episode.
    const moviePart = parts.find((p: string) => p.startsWith("movie:"));
    if (moviePart) {
      const k = parseInt(moviePart.split(":")[1], 10) || 1;
      return [
        {
          id: `${slug}/staffel-0/episode-${k}` + (isDub ? "|dub" : ""),
          title: `Film ${k}`,
          number: 1,
          url: `${this.base}/anime/${slug}/staffel-0/episode-${k}`,
        },
      ];
    }

    // Legacy id without an index: list the whole "Filme" tab.
    const season = isMovie ? "0" : seasonPart ? seasonPart.split(":")[1] : "1";
    const url = `${this.base}/anime/${slug}/staffel-${season}`;
    console.log("aniworld episodes: id=" + JSON.stringify(id) + " -> fetching " + url);

    const res = await fetch(url, { headers: { "Referer": `${this.base}/` } });
    const html = await res.text();
    if (!res.ok || !html) {
      console.log("aniworld episodes: status " + res.status + " at " + url);
      return [];
    }

    const escSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`/anime/${escSlug}/staffel-${season}/episode-(\\d+)`, "gi");

    const seen: { [k: number]: boolean } = {};
    const episodes: EpisodeDetails[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const num = parseInt(m[1], 10);
      if (seen[num]) continue;
      seen[num] = true;
      episodes.push({
        id: `${slug}/staffel-${season}/episode-${num}` + (isDub ? "|dub" : ""),
        title: `Episode ${num}`,
        number: num,
        url: `${this.base}/anime/${slug}/staffel-${season}/episode-${num}`,
      });
    }

    episodes.sort((a, b) => a.number - b.number);
    if (episodes.length === 0) {
      console.log("aniworld episodes: no episode links found at " + url);
    }
    return episodes;
  }

  async findEpisodeServer(episode: EpisodeDetails, _server: string): Promise<EpisodeServer> {
    const UA =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
    const wantDub = episode.id.indexOf("|dub") !== -1;
    const pageUrl = episode.url;

    const pageRes = await fetch(pageUrl, { headers: { "User-Agent": UA, "Referer": `${this.base}/` } });
    const page = await pageRes.text();
    if (!pageRes.ok || !page) {
      throw new Error("AniWorld episode page failed, status " + pageRes.status);
    }

    const attr = (tag: string, name: string): string => {
      const m = tag.match(new RegExp(name + '="([^"]*)"'));
      return m ? m[1].replace(/&amp;/g, "&") : "";
    };

    const buttons = (page.match(/<button[^>]*data-play-url="[^"]+"[^>]*>/g) || []).map((tag: string) => ({
      path: attr(tag, "data-play-url"),
      host: attr(tag, "data-provider-name"),
      label: attr(tag, "data-language-label"),
      langId: attr(tag, "data-language-id"),
    }));

    const wanted = String(_server || "VidMoly").toLowerCase();
    if (wanted !== "voe" && wanted !== "vidmoly") {
      throw new Error("Server " + _server + " is not supported.");
    }

    const candidates = buttons.filter((b: any) => b.host.toLowerCase() === wanted);
    if (candidates.length === 0) {
      console.log("aniworld: no " + wanted + " buttons, hosters found: " + buttons.map((b: any) => b.host).join(","));
      throw new Error("No " + wanted + " link found for this episode.");
    }

    const isDubLabel = (l: string) => /synchron/i.test(l);
    const pick =
      candidates.find((b: any) => (wantDub ? isDubLabel(b.label) : !isDubLabel(b.label))) || candidates[0];
    console.log("aniworld: using " + wanted + " [" + pick.label + "]");

    const target = pick.path.indexOf("http") === 0 ? pick.path : this.base + pick.path;

    if (wanted === "voe") {
      return await this.resolveVoe(target, pageUrl, UA);
    }
    return await this.resolveVidmoly(target, pageUrl, UA);
  }

  // ---------------------------------------------------------------- VidMoly

  async resolveVidmoly(target: string, pageUrl: string, UA: string): Promise<EpisodeServer> {
    const embedRes = await fetch(target, { headers: { "User-Agent": UA, "Referer": pageUrl } });
    const html = await embedRes.text();
    if (!html) throw new Error("Empty Vidmoly response, status " + embedRes.status);

    const m =
      html.match(/file\s*:\s*['"](https?:\/\/[^'"]+\.m3u8[^'"]*)['"]/i) ||
      html.match(/https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/i);
    if (!m) {
      console.log("aniworld: no m3u8 in hoster page, status " + embedRes.status + ": " + html.slice(0, 300));
      throw new Error("Could not find a stream URL in the Vidmoly page.");
    }

    return {
      server: "VidMoly",
      headers: { "Referer": "https://vidmoly.net/", "User-Agent": UA },
      videoSources: [{ url: (m[1] || m[0]).replace(/\\\//g, "/"), type: "m3u8", quality: "auto", subtitles: [] }],
    };
  }

  // -------------------------------------------------------------------- VOE

  async resolveVoe(target: string, pageUrl: string, UA: string): Promise<EpisodeServer> {
    const pageHeaders = {
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "User-Agent": UA,
    };

    // 1) AniWorld's play-url redirects to a VOE domain (domains rotate).
    const firstRes = await fetch(target, { headers: { ...pageHeaders, "Referer": pageUrl } });
    if (!firstRes.ok) throw new Error("VOE request failed, status " + firstRes.status);
    let html = await firstRes.text();
    let finalUrl = (firstRes as any).url || target;

    // 2) VOE sometimes answers with a tiny page that redirects via JS.
    //    Follow it (at most twice) until the JSON payload shows up.
    for (let hop = 0; hop < 2 && !this.hasVoePayload(html); hop++) {
      const redirect =
        html.match(/(?:window\.)?location(?:\.href)?\s*=\s*(["'])(https?:\/\/[^"']+)\1/i) ||
        html.match(/location\.(?:replace|assign)\(\s*(["'])(https?:\/\/[^"']+)\1\s*\)/i);
      if (!redirect) break;
      console.log("aniworld: following VOE JS redirect to " + redirect[2].split("?")[0]);
      const res = await fetch(redirect[2], { headers: { ...pageHeaders, "Referer": finalUrl } });
      if (!res.ok) throw new Error("VOE redirect request failed, status " + res.status);
      html = await res.text();
      finalUrl = (res as any).url || redirect[2];
    }

    const sources = this.extractVoeSources(html);
    if (sources.length === 0) {
      throw new Error("VOE stream data could not be decoded.");
    }

    return {
      server: "VOE",
      headers: { "Referer": finalUrl, "User-Agent": UA },
      videoSources: sources,
    };
  }

  hasVoePayload(html: string): boolean {
    return /<script\b[^>]*type=["']application\/json["']/i.test(html);
  }

  padBase64(value: string): string {
    const standard = String(value).replace(/-/g, "+").replace(/_/g, "/");
    return standard + "===".slice((standard.length + 3) % 4);
  }

  // Decoding chain used by VOE's current player page:
  // ROT13 -> strip junk markers -> base64 -> reverse with -3 char shift -> base64 -> JSON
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

  extractVoeSources(html: string): VideoSource[] {
    const blob = html.match(/<script\b[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/i);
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
}
