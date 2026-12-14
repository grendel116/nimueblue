import { API_ROOT } from "@/constants/api-root";
import { getTrackPlaysSync, isTrackDisabledSync } from "@/scripts/trackPlayUtils";
import { findDownload } from "@/scripts/downloadManager";
import type { TrackType } from "react-native-track-player";

// Mirlo serves every track's audio as an HLS playlist at this path.
// List endpoints (wishlist, collection, favorites) omit audio.url, so derive it from the id.
export function trackStreamPath(trackId: number | string): string {
  return `/v1/tracks/${trackId}/stream/playlist.m3u8`;
}

// Fisher-Yates: every order equally likely
export function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// A cover with one image at every size Mirlo's covers come in
export function coverSizes(url: string) {
  return { 60: url, 120: url, 300: url, 600: url, 960: url, 1200: url, 1500: url };
}

// Seconds as mm:ss
export function formatTime(seconds: number): string {
  if (!seconds || isNaN(seconds)) return "00:00";
  const total = Math.round(seconds);
  const minutes = String(Math.floor(total / 60)).padStart(2, "0");
  return `${minutes}:${String(total % 60).padStart(2, "0")}`;
}

// A Mirlo track counts plays and preview limits. Faircamp songs, stations, podcast episodes,
// and songs from other named sources don't
export function isMirloTrack(track?: RNTrack): boolean {
  return !(
    track?.fairplayerTrackId ||
    track?.liveStation ||
    track?.podcastEpisodeId ||
    (track?.source && !String(track.source).toLowerCase().startsWith("mirlo"))
  );
}

/**
 * Validates that an artwork URL meets the lower quality threshold.
 * Rejects empty strings, legacy desktop .ico files, and known microscopic dimensions (<= 32px).
 */
export function isQualityArtwork(rawUrl?: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (
    !trimmed.startsWith("http://") &&
    !trimmed.startsWith("https://") &&
    !trimmed.startsWith("data:") &&
    !trimmed.startsWith("file://")
  ) {
    return false;
  }

  const lower = trimmed.toLowerCase();

  // Reject generic placeholders and default silhouettes
  if (
    lower.includes("placeholder") ||
    lower.includes("default_cover") ||
    lower.includes("default-avatar") ||
    lower.includes("no-image") ||
    lower.includes("no_image")
  ) {
    return false;
  }

  // Reject ephemeral social media and temporary signed CDN links that expire or break
  if (
    /(?:^|\.)(?:fbcdn\.net|facebook\.com|cdninstagram\.com|licdn\.com)(?:$|\/)/i.test(lower) ||
    lower.includes("twimg.com/profile_images") ||
    lower.includes("discordapp.com/avatars") ||
    /[?&]oe=[0-9a-f]+/i.test(lower)
  ) {
    return false;
  }

  // Reject microscopic browser .ico files and generic favicons
  if (
    lower.endsWith(".ico") ||
    lower.includes("/favicon") ||
    lower.includes("favicon.") ||
    lower.includes("favicon-")
  ) {
    return false;
  }

  // Reject mobile bookmark touch-icons and low-res device icons
  if (
    lower.includes("apple-touch-icon") ||
    lower.includes("touch-icon") ||
    /(?:^|[\/_-])(?:ipad|iphone|android)(?:[\/._-]|$)/i.test(lower)
  ) {
    return false;
  }

  // Reject microscopic/tiny thumbnail indicators in URL path or parameters (<= 144px)
  if (
    /(?:^|[^a-z0-9])(?:16x16|32x32|48x48|64x64|72x72|80x80|96x96|120x120|128x128|144x144|16px|32px|48px|64px|72px|80px|96px|128px)(?:[^a-z0-9]|$)/i.test(
      lower,
    )
  ) {
    return false;
  }
  if (/[?&](?:w|h|width|height|size)=(?:1[0-4][0-9]|[1-9][0-9]?)(?:&|$)/i.test(lower)) {
    return false;
  }

  // Reject bare web pages that don't have an image path or extension
  if (!lower.startsWith("data:") && !lower.startsWith("file://")) {
    try {
      const parsed = new URL(trimmed);
      const path = parsed.pathname.toLowerCase();
      const hasImageExt =
        /\.(jpg|jpeg|png|webp|svg|gif|avif)(?:![a-z0-9_]+)?($|\?)/i.test(path) ||
        /\.(jpg|jpeg|png|webp|svg|gif|avif)/i.test(parsed.search);
      const hasImagePath =
        /(?:^|\/)(?:image|images|img|cover|covers|artwork|art|media|assets|uploads|photos|pictures|logos|radio_icon)(?:\/|$)/i.test(
          path,
        );
      if (!hasImageExt && !hasImagePath) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

/**
 * Resolves an image source only when it meets the artwork quality standards.
 */
export function resolveQualityArtworkSource(rawUrl?: string): { uri: string } | undefined {
  if (!isQualityArtwork(rawUrl)) return undefined;
  return { uri: resolveArtworkUrl(rawUrl) };
}

export function resolveStreamUrl(rawAudio: string): string {
  if (!rawAudio) return "";
  if (API_ROOT && API_ROOT !== "/") {
    const mirloMatch = rawAudio.match(/^https?:\/\/(?:api\.)?mirlo\.space(\/.*)$/i);
    if (mirloMatch) return `${API_ROOT.replace(/\/$/, "")}${mirloMatch[1]}`;
  }
  if (/^(https?|file|content):\/|^blob:/.test(rawAudio)) return rawAudio;
  const path = rawAudio.startsWith("/") ? rawAudio : `/${rawAudio}`;
  if (API_ROOT && API_ROOT !== "/" && path.startsWith(`${API_ROOT}/`)) return path;
  return `${API_ROOT}${path}`;
}

export function resolveArtworkUrl(rawUrl?: string): string {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("file://") ||
    trimmed.startsWith("data:")
  ) {
    return trimmed;
  }
  if (trimmed.startsWith("/")) {
    return `${API_ROOT}${trimmed}`;
  }
  return `${API_ROOT}/${trimmed}`;
}

// The player's TrackType values are these same strings; a type-only import keeps the native
// player module out of this file
export function audioTrackType(url: string): TrackType {
  const clean = url.split("?")[0];
  if (clean.endsWith(".m3u8")) return "hls" as TrackType;
  if (clean.endsWith(".mpd")) return "dash" as TrackType;
  return "default" as TrackType;
}

export interface TrackEntitlementContext {
  user?: LoggedInUser | null;
  trackGroup?: AlbumProps;
  playCount?: number;
  disabledTrackIds?: Set<number>;
}

/**
 * Evaluates whether a track can be played based on user ownership, release date,
 * and preview play thresholds.
 */
export function isTrackPlayable(
  track: RNTrack,
  context?: TrackEntitlementContext,
): boolean {
  const user = context?.user;
  const trackGroup = context?.trackGroup ?? track.trackGroup;

  // 0. A song saved on this phone always plays from its file
  if (findDownload({ ...track, trackGroup })) return true;

  // 1. Preview tracks are playable unless explicitly disabled or play cap reached
  if (track.isPreview) {
    const effectivePlayCount =
      context?.playCount ??
      (typeof track.id === "number" ? getTrackPlaysSync(track.id) : undefined);
    const isExhausted = Boolean(
      (track.id &&
        (context?.disabledTrackIds?.has(track.id) || isTrackDisabledSync(track.id))) ||
        (typeof trackGroup?.artist?.maxFreePlays === "number" &&
          typeof effectivePlayCount === "number" &&
          effectivePlayCount >= trackGroup.artist.maxFreePlays),
    );

    if (!isExhausted) {
      return true;
    }
  }

  // 2. Unreleased releases cannot be streamed
  if (trackGroup?.releaseDate && new Date(trackGroup.releaseDate) > new Date()) {
    return false;
  }

  // 3. User must be logged in to own a non-preview or exhausted track
  if (!user) {
    return false;
  }

  // 4. Owned tracks (bought individually, album purchased, or user is artist) remain playable
  return isTrackOwned(track, trackGroup, user);
}

export const isTrackOwnedOrPreview = (
  track: RNTrack,
  user?: LoggedInUser | null,
  trackGroup?: AlbumProps,
  disabledTrackIds?: Set<number>,
): boolean => isTrackPlayable(track, { user, trackGroup, disabledTrackIds });

export const isTrackOwned = (
  track: RNTrack,
  trackGroup?: AlbumProps,
  user?: LoggedInUser | null,
) => {
  if (!user || !track) {
    return false;
  }
  const lookInTrackGroup = trackGroup ?? track.trackGroup;

  // Checks if you are the owner/artist of the track
  const ownsTrack = Boolean(lookInTrackGroup && lookInTrackGroup.artistId === user.id);
  // Checks if you bought the track individually
  const boughtTrack = Boolean(
    user.userTrackPurchases?.some((utp) => utp.trackId === track.id),
  );
  // Checks if you bought the album that the track belongs to
  const albumId =
    lookInTrackGroup?.id ??
    (lookInTrackGroup as any)?.trackGroupId ??
    track.trackGroupId;
  const boughtTrackGroup = Boolean(
    lookInTrackGroup?.userTrackGroupPurchases?.some((utgp) => utgp.userId === user.id) ||
      (albumId && user.userTrackGroupPurchases?.some((utgp) => utgp.trackGroupId === albumId)),
  );
  return ownsTrack || boughtTrack || boughtTrackGroup;
};

const NAMED_HTML_ENTITIES: Record<string, string> = {
  // XML basics
  quot: '"',
  amp: "&",
  apos: "'",
  lt: "<",
  gt: ">",

  // Whitespace and symbols
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  plusmn: "±",
  micro: "µ",
  para: "¶",
  sect: "§",
  middot: "·",
  bull: "•",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  times: "×",
  divide: "÷",

  // Normalized Punctuation & Quotes (straightened for search and display consistency)
  lsquo: "'",
  rsquo: "'",
  sbquo: "'",
  ldquo: '"',
  rdquo: '"',
  bdquo: '"',
  laquo: '"',
  raquo: '"',
  lsaquo: "'",
  rsaquo: "'",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  prime: "′",
  Prime: "″",

  // Accented Latin characters
  aacute: "á", Aacute: "Á",
  agrave: "à", Agrave: "À",
  acirc: "â", Acirc: "Â",
  atilde: "ã", Atilde: "Ã",
  auml: "ä", Auml: "Ä",
  aring: "å", Aring: "Å",
  aelig: "æ", AElig: "Æ",
  ccedil: "ç", Ccedil: "Ç",
  eacute: "é", Eacute: "É",
  egrave: "è", Egrave: "È",
  ecirc: "ê", Ecirc: "Ê",
  euml: "ë", Euml: "Ë",
  iacute: "í", Iacute: "Í",
  igrave: "ì", Igrave: "Ì",
  icirc: "î", Icirc: "Î",
  iuml: "ï", Iuml: "Ï",
  ntilde: "ñ", Ntilde: "Ñ",
  oacute: "ó", Oacute: "Ó",
  ograve: "ò", Ograve: "Ò",
  ocirc: "ô", Ocirc: "Ô",
  otilde: "õ", Otilde: "Õ",
  ouml: "ö", Ouml: "Ö",
  oslash: "ø", Oslash: "Ø",
  oelig: "œ", OElig: "Œ",
  szlig: "ß",
  uacute: "ú", Uacute: "Ú",
  ugrave: "ù", Ugrave: "Ù",
  ucirc: "û", Ucirc: "Û",
  uuml: "ü", Uuml: "Ü",
  yacute: "ý", Yacute: "Ý",
  yuml: "ÿ", Yuml: "Ÿ",
  thorn: "þ", THORN: "Þ",
  eth: "ð", ETH: "Ð",
};

const WINDOWS_1252_MAP: Record<number, string> = {
  128: "€",
  130: "'",
  131: "ƒ",
  132: '"',
  133: "…",
  134: "†",
  135: "‡",
  136: "ˆ",
  137: "‰",
  138: "Š",
  139: "'",
  140: "Œ",
  142: "Ž",
  145: "'",
  146: "'",
  147: '"',
  148: '"',
  149: "•",
  150: "–",
  151: "—",
  152: "˜",
  153: "™",
  154: "š",
  155: "'",
  156: "œ",
  158: "ž",
  159: "Ÿ",
};

const CODE_POINT_NORMALIZATIONS: Record<number, string> = {
  8216: "'", // ‘
  8217: "'", // ’
  8218: "'", // ‚
  8219: "'", // ‛
  8220: '"', // “
  8221: '"', // ”
  8222: '"', // „
  8223: '"', // ‟
  8249: "'", // ‹
  8250: "'", // ›
  171: '"',  // «
  187: '"',  // »
};

/**
 * Decodes standard HTML entities, hexadecimal numeric entities (&#x27;),
 * decimal numeric entities (&#39;), and legacy Windows-1252 entity codes.
 */
export function decodeHtmlEntities(raw?: string): string {
  if (!raw || typeof raw !== "string" || !raw.includes("&")) return raw || "";

  return raw.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi,
    (match, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const code = parseInt(entity.slice(2), 16);
        if (!isNaN(code)) {
          if (CODE_POINT_NORMALIZATIONS[code]) return CODE_POINT_NORMALIZATIONS[code];
          if (WINDOWS_1252_MAP[code]) return WINDOWS_1252_MAP[code];
          if (code >= 0 && code <= 0x10ffff) {
            try {
              return String.fromCodePoint(code);
            } catch {
              return match;
            }
          }
        }
        return match;
      }
      if (entity.startsWith("#")) {
        const code = parseInt(entity.slice(1), 10);
        if (!isNaN(code)) {
          if (CODE_POINT_NORMALIZATIONS[code]) return CODE_POINT_NORMALIZATIONS[code];
          if (WINDOWS_1252_MAP[code]) return WINDOWS_1252_MAP[code];
          if (code >= 0 && code <= 0x10ffff) {
            try {
              return String.fromCodePoint(code);
            } catch {
              return match;
            }
          }
        }
        return match;
      }
      return (
        NAMED_HTML_ENTITIES[entity] ??
        NAMED_HTML_ENTITIES[entity.toLowerCase()] ??
        match
      );
    },
  );
}

/**
 * Converts rich HTML formatting (e.g. from Faircamp/Chorus feeds) to clean Markdown.
 */
export function htmlToMarkdown(html?: string): string {
  if (!html || typeof html !== "string") return "";
  if (!html.includes("<") && !html.includes("&")) return html;

  return decodeHtmlEntities(
    html
      .replace(/<p[^>]*>/gi, "")
      .replace(/<\/p>/gi, "\n\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)")
      .replace(/<(strong|b)[^>]*>([\s\S]*?)<\/(strong|b)>/gi, "**$2**")
      .replace(/<(em|i)[^>]*>([\s\S]*?)<\/(em|i)>/gi, "*$2*")
      .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, "- $1\n")
      .replace(/<\/?(ul|ol)[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const linkifyUrls = (text: string) => {
  // Simple regex to find URLs that aren't already in markdown format
  const urlRegex = /(?<!\]\()https?:\/\/[^\s\)]+(?!\))/g;

  return text.replace(urlRegex, (url) => {
    // Convert plain URLs to markdown format
    return `[${url}](${url})`;
  });
};

// The song's page on mirlo.space. Social apps and messages show it with the cover art
export function songPageUrl(track: RNTrack): string | undefined {
  const artistSlug = track.trackGroup?.artist?.urlSlug;
  const albumSlug = track.trackGroup?.urlSlug;
  if (
    !artistSlug ||
    artistSlug === "fairplayer" ||
    !albumSlug ||
    albumSlug.startsWith("fairplayer-") ||
    !track.id
  ) {
    return undefined;
  }
  return `https://mirlo.space/${artistSlug}/release/${albumSlug}/tracks/${track.id}`;
}
