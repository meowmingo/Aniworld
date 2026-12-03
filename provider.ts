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
    }));

    const vidmoly = buttons.filter((b: any) => b.host.toLowerCase() === "vidmoly");
    if (vidmoly.length === 0) {
      console.log("aniworld: no Vidmoly buttons, hosters found: " + buttons.map((b: any) => b.host).join(","));
      throw new Error("This episode has no Vidmoly link.");
    }

    const isDubLabel = (l: string) => /synchron/i.test(l);
    const pick =
      vidmoly.find((b: any) => (wantDub ? isDubLabel(b.label) : !isDubLabel(b.label))) || vidmoly[0];
    console.log("aniworld: using Vidmoly [" + pick.label + "]");

    const target = pick.path.indexOf("http") === 0 ? pick.path : this.base + pick.path;
    const redirRes = await fetch(target, { headers: { "User-Agent": UA, "Referer": pageUrl } });
    let html = await redirRes.text();
    if (!html) throw new Error("Empty response from the AniWorld redirect, status " + redirRes.status);

    const streamRe = /file\s*:\s*['"](https?:\/\/[^'"]+\.m3u8[^'"]*)['"]/i;
    const anyStreamRe = /https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/i;
    let found = html.match(streamRe) || html.match(anyStreamRe);

    // If the redirect page names a Vidmoly embed URL in plain text, load that page once.
    if (!found) {
      const embed = html.match(/https?:\/\/(?:www\.)?vidmoly\.[a-z]+\/[^"'\s\\<>]+/i);
      if (embed) {
        console.log("aniworld: following embed URL " + embed[0]);
        const embedRes = await fetch(embed[0], { headers: { "User-Agent": UA, "Referer": pageUrl } });
        html = await embedRes.text();
        found = html.match(streamRe) || html.match(anyStreamRe);
      }
    }

    if (!found) {
      console.log("aniworld: no m3u8 found, redirect status " + redirRes.status +
        ", length " + html.length + ", start: " + html.slice(0, 3000));
      throw new Error("AniWorld did not return a Vidmoly page for this episode (see log).");
    }

    const url = (found[1] || found[0]).replace(/\\\//g, "/");
    return {
      server: "VidMoly",
      headers: { "Referer": "https://vidmoly.net/", "User-Agent": UA },
      videoSources: [{ url, type: "m3u8", quality: "auto", subtitles: [] }],
    };
  }
}
