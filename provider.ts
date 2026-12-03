/// <reference path="./online-streaming-provider.d.ts" />
/// <reference path="./core.d.ts" />

class Provider {
  base: string = "https://aniworld.to";

  getSettings(): Settings {
    return {
      episodeServers: ["VidMoly"],
      supportsDub: true,
    };
  }

  async search(query: SearchOptions): Promise<SearchResult[]> {
    const seasonMatch = query.query.match(/season\s+(\d+)/i);
    const movieMatch = query.query.match(/\bmovie\b/i);

    const cleanQuery = query.query
      .replace(/season\s+\d+/i, "")
      .replace(/\bmovie\b/i, "")
      .trim();

    let suffix = "";
    if (seasonMatch) suffix = `|season:${seasonMatch[1]}`;
    else if (movieMatch) suffix = `|movie`;
    if (query.dub) suffix += "|dub";

    const url = `${this.base}/api/search/suggest?term=${encodeURIComponent(cleanQuery)}`;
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

    return data.shows
      .filter((item: any) => item.url && item.url.indexOf("/anime/") === 0)
      .map((item: any) => ({
        id: item.url.replace("/anime/", "") + suffix,
        title: item.name,
        url: `${this.base}${item.url}`,
        subOrDub: query.dub ? "dub" : "sub",
      }));
  }

  async findEpisodes(id: string): Promise<EpisodeDetails[]> {
    const parts = id.split("|");
    const slug = parts[0];
    const isMovie = parts.includes("movie");
    const seasonPart = parts.find((p: string) => p.startsWith("season:"));
    const isDub = parts.includes("dub");

    if (isMovie) {
      console.log("aniworld: movie lookup not implemented for the new layout");
      return [];
    }

    const season = seasonPart ? seasonPart.split(":")[1] : "1";
    const url = `${this.base}/anime/${slug}/staffel-${season}`;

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
    throw new Error("Playback not updated yet for the new AniWorld layout.");
  }
}
