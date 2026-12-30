import { t, bindText } from "../i18n/index.js";
// Utils.js
import AppState from "../state/state.js";
import { DownloadRecovery } from "../storage/downloadRecovery.js";
import { ProgressiveBatch } from "../storage/progressiveBatch.js";
import { hasSupportCooldown } from "./payItForward.js";
import { fetchAccountListPage, setNativeProgressiveList } from "./accountLists.js";
import { getShortDramaId, findShortDramaRequest } from "./shortDrama.js";
import { getCollectionContext, resolveCollectionRequest, collectCollectionItems } from "./collection.js";
import { isExtensionEnabledSync } from "./extensionState.js";
import { createHtmlFragment, replaceElementHtml } from "./html.js";
import {
  AudioBufferSource,
  BlobSource,
  BufferTarget,
  CanvasSource,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  getFirstEncodableAudioCodec,
  getFirstEncodableVideoCodec,
  Input,
  Mp4InputFormat,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
} from "mediabunny";
import {
  STORAGE_KEYS,
  DOWNLOAD_FOLDER_DEFAULT,
  DOM_IDS,
  FILE_STORAGE_LOCATION_TEMPLATE_PRESETS,
  DATA_PRUNE_MAX_WEEKS_TO_KEEP,
  PRUNE_AFTER_MAX_WEEKS_OF_LOW_DOWNLOADS,
  PRUNE_LOW_DOWNLOADS_COUNT,
  DOWNLOAD_TIER_THRESHOLDS,
  RECOMMENDATION_TIER_THRESHOLDS,
  DOWNLOAD_SUCCESS_MESSAGES,
  SCRAPER_DONE_MESSAGES,
  HYPE_TEMPLATES,
} from "../state/constants.js";
import {
  appendVideoId,
  hasVideoId,
  hasVideoIdInCache,
  loadProgressObject,
  getDownloadStatuses,
  findDownloadedIds,
  forgetDownloads,
} from "../storage/progress.js";
import {
  updateDownloaderList,
  hideDownloader,
  showMorpheusRateUsPage,
  showRateUsPopUpLegacy,
  updateDownloadButtonLabelSimple,
  updateBatchDownloadProgress,
  updateDownloadButtonLabel,
  showStatsSpan,
  createDownloaderWrapper,
  createModal,
  showToast,
  getExtensionVersion,
  createIcon,
} from "../downloader/ui.js";

// Extract username from URL path
export function getCurrentPageUsername() {
  const parts = window.location.pathname.split("/");
  const at = parts.find((p) => p.startsWith("@"));
  const username = at ? at.slice(1) : "😃";
  if (AppState.debug.active) {
    console.log("[Username Detection] getCurrentPageUsername:", {
      pathname: window.location.pathname,
      parts,
      foundAt: at,
      username,
    });
  }
  return username;
}

function decodeNamedEntitySlug(rawSlug, fallbackName = "") {
  const fallback = fallbackName || "";
  if (!rawSlug) {
    return { name: fallback, id: "" };
  }

  let decoded = rawSlug;
  try {
    decoded = decodeURIComponent(rawSlug);
  } catch (error) {
    console.warn("Failed to decode TikTok slug:", rawSlug, error);
  }

  const normalized = decoded.trim();
  const match = normalized.match(/^(.*?)-([0-9]{10,})$/);
  if (!match) {
    return {
      name: normalized || fallback,
      id: "",
    };
  }

  return {
    name: match[1].trim() || fallback,
    id: match[2],
  };
}

const PLAYLIST_RUNTIME_CONTEXT_TTL_MS = 30000;
const PLAYLIST_OVERLAY_SURFACE_SELECTORS = [
  "#login-modal",
  '[role="dialog"]',
  '[aria-modal="true"]',
  '[data-e2e*="modal"]',
  '[data-e2e*="video-detail"]',
];

function getPlaylistSlugFromValue(rawValue) {
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    return "";
  }

  const match = rawValue.match(/\/playlist\/([^/?#]+)/);
  if (match) {
    return match[1];
  }

  return rawValue
    .replace(/^[#/]+/, "")
    .split(/[?#]/)[0]
    .trim();
}

function isUserScopedPath(pathname = window.location.pathname) {
  return /^\/@[^/]+(?:\/.*)?$/.test(pathname || "");
}

function resolvePlaylistNameFromPage(playlistId, fallbackName = "") {
  const fallback = fallbackName || "Playlist";
  const normalizedPlaylistId = String(playlistId || "").trim();
  if (!normalizedPlaylistId) {
    return fallback;
  }

  try {
    const matchingAnchor = Array.from(
      document.querySelectorAll('a[href*="/playlist/"]'),
    ).find((anchor) => {
      if (!(anchor instanceof HTMLAnchorElement)) {
        return false;
      }

      const parsed = decodeNamedEntitySlug(
        getPlaylistSlugFromValue(anchor.getAttribute("href") || anchor.href),
        fallback,
      );

      return parsed.id === normalizedPlaylistId;
    });

    if (matchingAnchor instanceof HTMLAnchorElement) {
      const parsed = decodeNamedEntitySlug(
        getPlaylistSlugFromValue(
          matchingAnchor.getAttribute("href") || matchingAnchor.href,
        ),
        fallback,
      );

      if (parsed.name) {
        return parsed.name;
      }
    }
  } catch (error) {
    console.warn("Failed to resolve playlist name from page:", error);
  }

  return fallback;
}

function hasVisiblePlaylistOverlaySurface() {
  try {
    return PLAYLIST_OVERLAY_SURFACE_SELECTORS.some((selector) =>
      Array.from(document.querySelectorAll(selector)).some((element) => {
        if (!(element instanceof HTMLElement) || !element.offsetParent) {
          return false;
        }

        const hasPlaylistModalShape = Boolean(
          element.querySelector('[data-e2e="modal-close-inner-button"]') &&
          element.querySelector('[data-e2e="browse-video-desc"]'),
        );

        if (hasPlaylistModalShape) {
          return true;
        }

        // Only use targeted querySelector — reading .textContent on a large
        // dialog forces a full-subtree walk and can freeze the page.
        return Boolean(
          element.querySelector(
            'button[data-e2e*="share"], [data-e2e*="share"] button, button[aria-label*="Share"], [role="button"][aria-label*="Share"], [data-e2e*="share"]',
          ),
        );
      }),
    );
  } catch (error) {
    console.warn("Failed to inspect playlist overlay surfaces:", error);
    return false;
  }
}

function getBaseProfileOrCollectionPageInfo() {
  const path = window.location.pathname;

  // Check if it's a profile page: /@username with optional trailing slash
  // Only match the profile root, NOT sub-paths like /video/, /live/, /photo/, etc.
  // Also allow known profile tab paths: /@username, /@username/, /@username/collection/...
  const profileMatch = path.match(/^\/@([^/]+)(\/.*)?$/);
  const subPath = profileMatch?.[2] || "";
  // Valid profile sub-paths are: none, /, or /collection/...
  // Invalid: /video/..., /live/..., /photo/..., etc.
  const invalidSubPaths = /^\/(video|live|photo)\//;
  const isProfile = !!profileMatch && !invalidSubPaths.test(subPath);

  // Check if it's a collection page: /@username/collection/collection-name
  const collectionMatch = path.match(/\/@[^/]+\/collection\/([^/?#]+)/);
  const isCollection = !!collectionMatch;
  let collectionName = "";

  const playlistSlug = getPlaylistSlugFromValue(path);
  const isPlaylist = /\/playlist\//.test(path) && !!playlistSlug;
  let playlistName = "";
  let playlistId = "";

  if (isCollection && collectionMatch) {
    try {
      const raw = decodeURIComponent(collectionMatch[1]);
      collectionName = raw.replace(/-\d+$/, "");
    } catch (e) {
      console.warn("Failed to decode collection name:", e);
    }
  }

  if (isPlaylist && playlistSlug) {
    const parsed = decodeNamedEntitySlug(playlistSlug, "Playlist");
    playlistName = parsed.name;
    playlistId = parsed.id;
  }

  return {
    isProfile: isProfile || isCollection || isPlaylist,
    isCollection,
    collectionName,
    isPlaylist,
    playlistName,
    playlistId,
    playlistSource: isPlaylist ? "route" : null,
    isTransientPlaylist: false,
  };
}

function getRuntimePlaylistContext() {
  // Shared page-state helpers stay route-driven. Treating the transient modal as a
  // full playlist page breaks normal profile-page rendering.
  return null;
}

function resetPlaylistRuntimeState() {
  AppState.playlist.currentId = null;
  AppState.playlist.currentName = "";
  AppState.playlist.requestUrl = "";
  AppState.playlist.itemIds = [];
  AppState.playlist.lastHydratedAt = 0;
  AppState.playlist.lastPrimedAt = 0;
  AppState.playlist.lastRequestSeenAt = 0;
  AppState.playlist.isHydrating = false;
}

function primePlaylistRuntimeContext(rawValue, fallbackName = "") {
  const slug = getPlaylistSlugFromValue(rawValue);
  if (!slug) {
    return null;
  }

  const parsed = decodeNamedEntitySlug(slug, fallbackName || "Playlist");
  if (!parsed.id) {
    return null;
  }

  if (
    AppState.playlist.currentId &&
    AppState.playlist.currentId !== parsed.id
  ) {
    resetPlaylistRuntimeState();
  }

  AppState.playlist.currentId = parsed.id;
  AppState.playlist.currentName = parsed.name || fallbackName || "Playlist";
  AppState.playlist.lastPrimedAt = Date.now();
  return parsed;
}

function handlePlaylistAnchorPriming(eventTarget) {
  if (!(eventTarget instanceof Element)) {
    return false;
  }

  const playlistAnchor = eventTarget.closest('a[href*="/playlist/"]');
  if (!(playlistAnchor instanceof HTMLAnchorElement)) {
    return false;
  }

  if (playlistAnchor.closest("#" + DOM_IDS.DOWNLOADER_WRAPPER)) {
    return false;
  }

  const fallbackName =
    playlistAnchor.querySelector("span")?.textContent?.trim() ||
    playlistAnchor.textContent?.trim() ||
    "Playlist";

  return Boolean(
    primePlaylistRuntimeContext(
      playlistAnchor.getAttribute("href") || playlistAnchor.href,
      fallbackName,
    ),
  );
}

if (!window.ettpd__playlistContextPrimingBound) {
  window.ettpd__playlistContextPrimingBound = true;
  document.addEventListener(
    "pointerdown",
    (event) => {
      handlePlaylistAnchorPriming(event.target);
    },
    true,
  );
}

export function syncPlaylistStateWithLocation() {
  const pageInfo = isOnProfileOrCollectionPage();

  if (!pageInfo.isPlaylist || !pageInfo.playlistId) {
    const hasTransientPlaylistState = Boolean(
      AppState.playlist.currentId ||
      AppState.playlist.itemIds.length ||
      AppState.playlist.requestUrl,
    );

    const lastPrimedAt = Number(AppState.playlist.lastPrimedAt) || 0;
    const lastRequestSeenAt = Number(AppState.playlist.lastRequestSeenAt) || 0;
    const recentlyPrimed =
      lastPrimedAt > 0 &&
      Date.now() - lastPrimedAt < PLAYLIST_RUNTIME_CONTEXT_TTL_MS;
    const recentlyObserved =
      lastRequestSeenAt > 0 &&
      Date.now() - lastRequestSeenAt < PLAYLIST_RUNTIME_CONTEXT_TTL_MS;

    if (
      hasTransientPlaylistState &&
      (recentlyPrimed ||
        recentlyObserved ||
        hasVisiblePlaylistOverlaySurface() ||
        AppState.downloading.isDownloadingAll)
    ) {
      return pageInfo;
    }

    if (hasTransientPlaylistState) {
      resetPlaylistRuntimeState();
    }
    return pageInfo;
  }

  if (AppState.playlist.currentId !== pageInfo.playlistId) {
    resetPlaylistRuntimeState();
  }

  AppState.playlist.currentId = pageInfo.playlistId;
  AppState.playlist.currentName = pageInfo.playlistName || "Playlist";
  return pageInfo;
}

export function getPlaylistIdFromRequestUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";

  try {
    const parsed = new URL(rawUrl, window.location.origin);
    if (!parsed.pathname.includes("/api/mix/item_list/")) return "";
    return parsed.searchParams.get("mixId") || "";
  } catch (error) {
    console.warn("Failed to parse playlist request URL:", rawUrl, error);
    return "";
  }
}

export function rememberPlaylistRequestUrl(rawUrl, options = {}) {
  const { touchLastSeen = true } = options;

  try {
    const parsed = new URL(rawUrl, window.location.origin);
    if (!parsed.pathname.includes("/api/mix/item_list/")) return null;

    const mixId = parsed.searchParams.get("mixId") || "";
    const basePageInfo = getBaseProfileOrCollectionPageInfo();
    if (!mixId || (!basePageInfo.isProfile && !isUserScopedPath())) {
      return null;
    }

    if (
      basePageInfo.isPlaylist &&
      basePageInfo.playlistId &&
      mixId !== basePageInfo.playlistId
    ) {
      return null;
    }

    if (AppState.playlist.currentId && AppState.playlist.currentId !== mixId) {
      resetPlaylistRuntimeState();
    }

    const normalizedUrl = parsed.toString();
    AppState.playlist.currentId = mixId;
    AppState.playlist.currentName = resolvePlaylistNameFromPage(
      mixId,
      basePageInfo.playlistName || AppState.playlist.currentName || "Playlist",
    );
    AppState.playlist.requestUrl = normalizedUrl;
    if (touchLastSeen) {
      AppState.playlist.lastRequestSeenAt = Date.now();
    }
    return normalizedUrl;
  } catch (error) {
    console.warn("Failed to remember playlist request URL:", rawUrl, error);
    return null;
  }
}

export function rememberCurrentPlaylistItems(
  items,
  playlistId = null,
  requestUrl = "",
  options = {},
) {
  const { touchLastSeen = Boolean(requestUrl) } = options;
  if (!Array.isArray(items)) {
    return false;
  }

  const basePageInfo = getBaseProfileOrCollectionPageInfo();
  const activePlaylistId = String(
    playlistId ||
      AppState.playlist.currentId ||
      basePageInfo.playlistId ||
      getPlaylistIdFromRequestUrl(requestUrl) ||
      "",
  ).trim();

  if (!activePlaylistId) {
    return false;
  }

  if (
    basePageInfo.isPlaylist &&
    basePageInfo.playlistId &&
    activePlaylistId !== basePageInfo.playlistId
  ) {
    return false;
  }

  if (
    AppState.playlist.currentId &&
    AppState.playlist.currentId !== activePlaylistId
  ) {
    resetPlaylistRuntimeState();
  }

  const mergedIds = new Set(AppState.playlist.itemIds.map(String));
  let changed = false;

  items.forEach((item) => {
    const id = item?.id ?? item?.videoId;
    const normalizedId = id == null ? "" : String(id).trim();
    if (!normalizedId) return;
    if (!mergedIds.has(normalizedId)) {
      mergedIds.add(normalizedId);
      changed = true;
    }
  });

  if (!mergedIds.size) return false;

  AppState.playlist.currentId = activePlaylistId;
  AppState.playlist.currentName = resolvePlaylistNameFromPage(
    activePlaylistId,
    basePageInfo.playlistName || AppState.playlist.currentName || "Playlist",
  );
  AppState.playlist.itemIds = Array.from(mergedIds);
  if (!AppState.playlist.lastPrimedAt) {
    AppState.playlist.lastPrimedAt = Date.now();
  }
  if (requestUrl) {
    AppState.playlist.requestUrl = requestUrl;
    if (touchLastSeen) {
      AppState.playlist.lastRequestSeenAt = Date.now();
    }
  }

  return changed;
}

export function findRecentPlaylistRequestUrl(playlistId = null) {
  const pageInfo = isOnProfileOrCollectionPage();
  const targetPlaylistId =
    playlistId || pageInfo.playlistId || AppState.playlist.currentId || "";

  if (!targetPlaylistId) {
    return null;
  }

  let latestUrl = null;
  let latestStartTime = -Infinity;

  try {
    const entries = performance.getEntriesByType?.("resource") || [];
    entries.forEach((entry) => {
      if (!entry?.name || !String(entry.name).includes("/api/mix/item_list/")) {
        return;
      }

      if (getPlaylistIdFromRequestUrl(entry.name) !== targetPlaylistId) {
        return;
      }

      const startTime = Number(entry.startTime) || 0;
      if (startTime >= latestStartTime) {
        latestStartTime = startTime;
        latestUrl = entry.name;
      }
    });
  } catch (error) {
    console.warn("Failed to inspect resource timing entries:", error);
  }

  if (latestUrl) {
    return (
      rememberPlaylistRequestUrl(latestUrl, { touchLastSeen: false }) ||
      latestUrl
    );
  }

  if (
    AppState.playlist.requestUrl &&
    getPlaylistIdFromRequestUrl(AppState.playlist.requestUrl) ===
      targetPlaylistId
  ) {
    return AppState.playlist.requestUrl;
  }

  return null;
}

function getRenderableItemsForCurrentPage(pageInfo) {
  const items = Object.values(AppState.allItemsEverSeen).flat();
  if (!pageInfo?.isPlaylist) {
    return items;
  }

  const playlistIds = new Set(AppState.playlist.itemIds.map(String));
  if (!playlistIds.size) {
    return [];
  }

  return items.filter((item) => {
    const id = item?.id ?? item?.videoId;
    const normalizedId = id == null ? "" : String(id).trim();
    return normalizedId ? playlistIds.has(normalizedId) : false;
  });
}

/**
 * Checks if we're currently on a profile or collection page
 * @returns {Object} { isProfile: boolean, isCollection: boolean, collectionName: string, isPlaylist: boolean, playlistName: string, playlistId: string, playlistSource: string | null, isTransientPlaylist: boolean }
 */
export function isOnProfileOrCollectionPage() {
  const basePageInfo = getBaseProfileOrCollectionPageInfo();
  if (basePageInfo.isPlaylist) {
    return basePageInfo;
  }

  const runtimePlaylistContext = getRuntimePlaylistContext(basePageInfo);
  if (!runtimePlaylistContext) {
    return basePageInfo;
  }

  return {
    ...basePageInfo,
    isProfile: true,
    isPlaylist: true,
    playlistName: runtimePlaylistContext.playlistName,
    playlistId: runtimePlaylistContext.playlistId,
    playlistSource: runtimePlaylistContext.playlistSource,
    isTransientPlaylist: runtimePlaylistContext.isTransientPlaylist,
  };
}

/**
 * Detect the current tab name from page context
 * @returns {string} Tab name (videos, reposts, liked, favorites, or collection name)
 */
export function detectCurrentTabName() {
  const pageInfo = isOnProfileOrCollectionPage();

  // First check if scrapper has selected tab
  if (AppState.scrapperDetails.selectedTab) {
    // If it's a collection tab, use the actual collection name
    if (AppState.scrapperDetails.selectedTab === "collection") {
      const collectionName =
        AppState.scrapperDetails.selectedCollectionName ||
        pageInfo.collectionName ||
        pageInfo.playlistName;
      if (collectionName) {
        console.log("[Tab Detection] Using collection name:", collectionName);
        return collectionName;
      }
    }
    console.log(
      "[Tab Detection] Using scrapper selectedTab:",
      AppState.scrapperDetails.selectedTab,
    );
    return AppState.scrapperDetails.selectedTab;
  }

  // Check for collection page
  if (pageInfo.isCollection && pageInfo.collectionName) {
    console.log(
      "[Tab Detection] Using collection name:",
      pageInfo.collectionName,
    );
    return pageInfo.collectionName;
  }

  if (pageInfo.isPlaylist && pageInfo.playlistName) {
    console.log("[Tab Detection] Using playlist name:", pageInfo.playlistName);
    return pageInfo.playlistName;
  }

  // Try to detect from URL or active tab
  const path = window.location.pathname;

  // Check for collection in URL
  const collectionMatch = path.match(/\/@[^/]+\/collection\/([^/]+)/);
  if (collectionMatch) {
    try {
      const raw = decodeURIComponent(collectionMatch[1]);
      const collectionName = raw.replace(/-\d+$/, "");
      console.log(
        "[Tab Detection] Detected collection from URL:",
        collectionName,
      );
      return collectionName;
    } catch (e) {
      console.warn("Failed to decode collection name:", e);
    }
  }

  const selectedTab = document.querySelector('[role="tab"][aria-selected="true"]:is([data-e2e="videos-tab"], [data-e2e="repost-tab"], [data-e2e="favorites-tab"], [data-e2e="liked-tab"])');
  if (selectedTab) {
    return { "videos-tab": "videos", "repost-tab": "reposts", "favorites-tab": "favorites", "liked-tab": "liked" }[selectedTab.getAttribute("data-e2e")];
  }

  // Check for liked tab (if user is on their own profile)
  try {
    const likedTab = getLikedTab();
    if (likedTab && likedTab.offsetParent && likedTab.getAttribute("aria-selected") !== "false") {
      console.log("[Tab Detection] Detected liked tab");
      return "liked";
    }
  } catch (e) {
    // Ignore errors
  }

  // Default to videos for profile pages
  if (pageInfo.isProfile) {
    console.log("[Tab Detection] Defaulting to videos for profile page");
    return "videos";
  }

  // Fallback
  console.log("[Tab Detection] Fallback to videos");
  return "videos";
}

// TikTok also sets isAd on ordinary posts whose creator allows them to be used in ads.
export function isSkippedAd(item) {
  if (!AppState.downloadPreferences.skipAds || !item?.isAd) return false;
  const [, owner, openId] = window.location.pathname.match(/^\/@([^/]+)(?:\/(?:video|photo)\/(\d+))?/) || [];
  if (!owner) return true;
  if (openId) return String(item.id) !== openId;
  const author = item.author?.uniqueId || item.author;
  if (String(author).toLowerCase() === owner.toLowerCase()) return false;
  return !document.querySelector(`[data-e2e$="-item"] a[href*="/${CSS.escape(String(item.id))}"]`);
}

// Simple hash by concatenating IDs
export function getDisplayedItemsHash(items = []) {
  return items
    .filter((it) => !isSkippedAd(it))
    .map((i) => i.id)
    .join("");
}

// Find "Liked" tab element
export function getLikedTab() {
  return Array.from(document.querySelectorAll('p[role="tab"]')).find(
    (tab) => tab.textContent.trim() === "Liked",
  );
}

export function getPostInfoFrom(startElement, options) {
  function logStrategy(name, value) {
    if (value) {
      console.log(
        `ETTVD_INFO_DEBUG-${options?.origin} strategy-${name}: ${value}`,
      );
    }
  }

  function findUsername(el) {
    if (!el) return null;

    // Strategy 1: <a href="/@username">
    if (el.tagName === "A" && el.href?.includes("/@")) {
      const match = el.getAttribute("href")?.match(/\/@([\w._-]+)/)[1];
      if (match) {
        logStrategy("1-a-tag-href", match[1]);
        return match[1];
      }
    }

    // Strategy 2: TikTok e2e username markers
    if (
      el.dataset?.e2e === "video-author-uniqueid" ||
      el.dataset?.e2e === "explore-card-user-unique-id"
    ) {
      const text = el.textContent?.trim() || null;
      logStrategy("2-e2e-username-marker", text);
      return text;
    }

    return null;
  }

  function findAuthorUsernameUsingAvatarBlock(container) {
    if (!container) return;
    const avatarAnchor = container.querySelector(
      'a[data-e2e="browse-user-avatar"]',
    );
    if (!avatarAnchor) return null;

    const containerDiv = avatarAnchor.closest("div");
    const usernameAnchor = containerDiv?.querySelector('a[href^="/@"]');
    const href = usernameAnchor?.getAttribute("href");
    const match = href?.match(/^\/@([\w.-]+)$/);
    const username = match ? match[1] : null;
    logStrategy("3-avatar-profile-block", username);
    return username;
  }

  function findAuthorUsernameByFYP(container) {
    if (!container) return;

    const el = container.querySelector('[data-e2e="video-author-uniqueid"]');
    const text = el?.textContent?.trim() || null;
    logStrategy("4-fyp-author", text);
    return text;
  }

  function findDescription(el) {
    if (!el) return null;

    const descEl =
      el.querySelector('[data-e2e="explore-card-desc"]') ||
      el.querySelector('[data-e2e="new-desc-span"]') ||
      el.querySelector('[data-e2e="video-desc"]') ||
      el.querySelector(".css-1clj8ti-DivVideoExploreCardDesc");

    const description = descEl?.textContent?.trim() || null;
    if (description) {
      console.log(
        `ETTVD_INFO_DEBUG-${options?.origin}  description-found: ${description}`,
      );
    }
    return description;
  }

  function deepSearch(el) {
    if (!el) return {};
    let username = findUsername(el);
    let description = findDescription(el);

    for (const child of el.children || []) {
      if (!username || !description) {
        const childResult = deepSearch(child);
        username ||= childResult.username;
        description ||= childResult.description;
      }
    }

    return { username, description };
  }

  let current = startElement;
  if (!current) {
    console.log(
      `ETTVD_INFO_DEBUG-${options?.origin}  strategy-5-no-explore-item, fallback to startElement`,
    );
    current = startElement;
  }
  // Step 1: fallback global strategies
  const fallback1 = findAuthorUsernameUsingAvatarBlock(current);
  const fallback2 = findAuthorUsernameByFYP(current);

  // Step 2: Go up until we find explore container

  while (current && !current.dataset?.e2e?.includes("explore-item")) {
    current = current.parentElement;
  }

  if (!current) {
    console.log(
      `ETTVD_INFO_DEBUG-${options?.origin}  strategy-5-no-explore-item, fallback to startElement`,
    );
    current = startElement;
  }

  // Step 3: Search downward in the scoped card/container
  const queue = [current];
  let username = null;
  let description = null;

  while (queue.length && (!username || !description)) {
    const el = queue.shift();
    if (!el) continue;
    const info = deepSearch(el);
    username ||= info.username;
    description ||= info.description;

    for (const child of el.children || []) {
      queue.push(child);
    }
  }

  const finalUsername = username || fallback1 || fallback2 || null;
  logStrategy(`final`, finalUsername);

  return {
    username: finalUsername,
    description,
  };
}

export function setDownloadFolderName(folderName) {
  if (typeof folderName !== "string") {
    throw new Error("Folder name must be a string.");
  }

  let cleaned = folderName.trim().replace(/^\.\/+/, ""); // remove leading './'
  // remove end slashes
  if (cleaned.endsWith("/")) {
    cleaned = cleaned.slice(0, -1);
  }
  const segments = cleaned.split("/");

  if (segments.length === 0 || segments[0] === "") {
    throw new Error("Invalid folder name: Empty or root segment.");
  }

  // Validate each segment
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      /[<>:"\\|?*\x00-\x1F]/.test(segment)
    ) {
      throw new Error(
        "Invalid folder name: Contains invalid characters or segments.",
      );
    }
  }

  // Final validated relative path
  let safePath = segments.map((s) => s.trim()).join("/");

  if (!safePath.endsWith("/")) {
    safePath += "/";
  }

  localStorage.setItem(STORAGE_KEYS.DOWNLOAD_FOLDER, safePath);
  AppState.downloadPreferences.folderName = safePath;
}

function isBulkDownload() {
  const kind = downloadRecovery.operation?.kind;
  return !!kind && !["single", "images"].includes(kind);
}

export function getDownloadFilePath(
  media,
  { imageIndex = 0, options = {} } = {},
) {
  try {
    const bulk = options.bulk ?? (options.profileBatch || isBulkDownload());
    const template =
      options.template ||
      (bulk && AppState.downloadPreferences.bulkPathTemplate?.template) ||
      AppState.downloadPreferences.fullPathTemplate?.template ||
      getDefaultPresetTemplate()?.template;
    function getFieldMaxLength(template, fieldName) {
      const regex = new RegExp(`\\{${fieldName}:(\\d+)`);
      const match = template?.match(regex);
      return match ? Number(match[1]) : undefined;
    }

    const sanitize = (val) =>
      (val ?? "")
        .toString()
        .replace(/[^\p{L}\p{N}_\-.]+/gu, "-")
        .slice(0, 100);

    // Special sanitize for descriptions - handles Chinese/non-UTF-8 characters
    // Respects maxLen from template or uses a reasonable default (100)
    // Also preserves hashtags (#) which are commonly used in TikTok descriptions
    const sanitizeDesc = (val, maxLen = 100) => {
      const str = (val ?? "").toString();
      // Replace invalid characters but preserve Chinese/Unicode characters and hashtags
      const sanitized = str.replace(/[^\p{L}\p{N}_\-.#]+/gu, "-");
      // Use maxLen from template or default to 100 characters
      return sanitized.length > maxLen ? sanitized.slice(0, maxLen) : sanitized;
    };

    // Special sanitize for hashtags - preserves the "#" symbol
    const sanitizeHashtag = (val) => {
      const str = (val ?? "").toString();
      // Replace invalid filename characters but preserve #, alphanumeric, _, -, and .
      // Process character by character: preserve allowed chars and #, replace others with dash
      const sanitized = str
        .split("")
        .map((char) => {
          // Allow letters, numbers, underscore, dash, dot, and # symbol
          if (/[\p{L}\p{N}_\-.]/u.test(char) || char === "#") {
            return char;
          }
          return "-";
        })
        .join("")
        .replace(/-+/g, "-"); // Collapse multiple dashes
      return sanitized.slice(0, 100);
    };

    const formattedDate = (date) => {
      if (!date || typeof date != "object") return;
      return (
        date.getFullYear() +
        "-" +
        String(date.getMonth() + 1).padStart(2, "0") +
        "-" +
        String(date.getDate()).padStart(2, "0") +
        "_" +
        String(date.getHours()).padStart(2, "0") +
        String(date.getMinutes()).padStart(2, "0")
      );
    };

    const extension = media?.isImage ? ".jpeg" : ".mp4";
    const sequenceNumber = imageIndex + 1;
    const isMultiImage = media?.imagePostImages?.length > 1;
    const descMaxLen = getFieldMaxLength(template, "desc");
    const isDescMaxLenDefined = descMaxLen !== undefined;
    const rawVideoId = sanitize(media.videoId || media.id);
    const qualityValue =
      options.quality ||
      options.qualityTier ||
      media.qualityLabel ||
      media.qualityTier;
    const quality = String(qualityValue || "SD").toLowerCase() === "hd"
      ? "HD"
      : "SD";
    const hashtags = (media?.hashtags || []).map((tag) => {
      const tagName = tag.name || tag;
      // Add "#" prefix if it doesn't already start with "#"
      const prefixedTag = tagName.startsWith("#") ? tagName : `#${tagName}`;
      return sanitizeHashtag(prefixedTag);
    });
    const createTime = formattedDate(media.createTime);
    const tabName = options.tabName || media.tabName || AppState.scrapperDetails.selectedTab || "";
    const collectionName = sanitize(
      options.collectionName || AppState.scrapperDetails.selectedCollectionName || tabName || "collection",
    );
    const list = tabName || (bulk ? detectCurrentTabName() : "");
    const listName = ["collection", "playlist"].includes(list)
      ? collectionName
      : ["videos", "liked", "reposts", "favorites"].includes(list) ? toTitleCase(list) : sanitize(list);
    const fieldValues = {
      videoId: rawVideoId,
      authorUsername: sanitize(media.authorId),
      authorNickname: sanitize(media.authorNickname),
      desc: sanitizeDesc(media.desc, isDescMaxLenDefined ? descMaxLen : 100),
      musicTitle: sanitize(media.musicTitle),
      musicAuthor: sanitize(media.musicAuthor),
      views: sanitize(media.views),
      duration: sanitize(media.duration),
      hashtags: hashtags.join(""),
      hashtag: hashtags[0],
      createTime: sanitize(
        media.createTime ? createTime : "-",
      ),
      createMonth: createTime?.slice(0, 7),
      downloadTime: formattedDate(new Date()),
      tabName,
      listName,
      isImage: media.isImage,
      isAd: media.isAd,
      quality,
    };

    const fullTemplate = template?.trim();

    const resolvedPath = fullTemplate
      ? applyTemplate(
          fullTemplate.startsWith("@/")
            ? `${DOWNLOAD_FOLDER_DEFAULT}${fullTemplate.slice(1)}`
            : fullTemplate,
          fieldValues,
          {
            sequenceNumber,
            isMultiImage,
            collectionName,
            profileBatch: options.profileBatch ||
              (bulk && /\{listName[:|}]/.test(fullTemplate) && getCurrentPageUsername() !== "😃"),
          },
        )
      : `${DOWNLOAD_FOLDER_DEFAULT}@${
          fieldValues.authorUsername || "unknown"
        }/${fieldValues.authorUsername || "user"}-${fieldValues.videoId}`;

    const stem = resolvedPath.replace(/\.(?:mp4|jpe?g|png|webp|gif|webm|mov|m4v|avif|heic)$/i, "") || "download";
    const imageSuffix = media?.isImage && isMultiImage && !/\{sequenceNumber(?:[:|}])/.test(template)
      ? `-${sequenceNumber}` : "";
    return sanitizeDownloadFilename(`${stem}${imageSuffix}${extension}`);
  } catch (err) {
    console.error(err);
    return `tiktok-${media?.isImage ? "image.jpeg" : "video.mp4"}`;
  }
}

export const applyTemplate = (
  tpl,
  fieldValues,
  { sequenceNumber, isMultiImage, collectionName, profileBatch = false },
) => {
  const tplHasListFolder = /\{(?:tabName|listName)(?:[:|}])/.test(tpl);
  const isProfileBatch = profileBatch || !!AppState.downloading?.accountBatch ||
    AppState.scrapperDetails.isAutoBatchDownloading &&
    ["downloading", "ongoing"].includes(AppState.scrapperDetails.scrappingStage);
  const tabIsFolder = /(?:^|\/)\{tabName[^}]*\}(?=\/|$)/.test(tpl);

  return tpl.replace(
    /\{(\w+)(?::(-?\d+))?(?:\|([^}]+))?\}/g,
    (_, key, maxLenRaw, fallbackRaw) => {
      const maxLen = maxLenRaw ? Number(maxLenRaw) : undefined;
      const isRequiredSequence =
        key === "sequenceNumber" && fallbackRaw === "required";

      if (key === "sequenceNumber") {
        if (isRequiredSequence || (fieldValues.isImage && isMultiImage))
          return sequenceNumber;
        return "";
      }

      if (key === "ad") return fieldValues.isAd ? "ad" : "";
      if (key === "mediaType") return fieldValues.isImage ? "image" : "video";

      if (key === "tabName") {
        const tab = String(fieldValues.tabName || (isProfileBatch ? AppState.scrapperDetails.selectedTab : "") || fallbackRaw || "");
        if (tab.toLowerCase() === "collection" && collectionName) {
          return tabIsFolder ? `Collections/${collectionName}` : `Collections-${collectionName}`;
        }
        return toTitleCase(tab);
      }

      // Normal value lookup
      let val = fieldValues[key];

      if (
        key === "authorUsername" &&
        fallbackRaw === ":profile:" &&
        tplHasListFolder &&
        isProfileBatch
      ) {
        val = getCurrentPageUsername() || val;
      }

      const hasFieldValue = val != null && val !== "";
      if (!hasFieldValue) {
        val = fallbackRaw === ":profile:" ? getCurrentPageUsername() || "unknown" : fallbackRaw ?? `missing-${key}`;
      }
      val = String(val);
      // Support negative maxLen to take last N characters (e.g., {videoId:-4} for last 4 chars)
      if (maxLen !== undefined && hasFieldValue) {
        if (maxLen < 0) {
          val = val.slice(maxLen); // Negative slice takes from end
        } else {
          val = val.slice(0, maxLen);
        }
      }
      return val;
    },
  );
};

const WINDOWS_RESERVED_FILE_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

function splitTrailingExtension(value) {
  const str = (value ?? "").toString();
  const match = str.match(/(\.[A-Za-z0-9]{1,10})$/u);
  if (!match || match.index <= 0) {
    return { stem: str, extension: "" };
  }

  return {
    stem: str.slice(0, -match[1].length),
    extension: match[1],
  };
}

function shortenDownloadPathSegment(value) {
  const encoder = new TextEncoder();
  if (encoder.encode(value).length <= 240) return value;
  const characters = Array.from(value);
  let suffix = "";
  let suffixBytes = 0;
  for (const character of characters.slice().reverse()) {
    const size = encoder.encode(character).length;
    if (suffixBytes + size > 64) break;
    suffix = character + suffix;
    suffixBytes += size;
  }
  let prefix = "";
  let prefixBytes = 0;
  for (const character of characters) {
    const size = encoder.encode(character).length;
    if (prefixBytes + size > 239 - suffixBytes) break;
    prefix += character;
    prefixBytes += size;
  }
  return `${prefix.replace(/[.\-_ ]+$/g, "")}-${suffix.replace(/^[.\-_ ]+/g, "")}`;
}

function cleanDownloadPathSegment(segment, fallback = "download") {
  const raw = (segment ?? "").toString().normalize("NFKC").trim();
  const hasAtPrefix = raw.startsWith("@");
  let body = hasAtPrefix ? raw.slice(1) : raw;
  const hadLeadingDot = /^\.+/.test(body);

  body = body
    .replace(/[<>:"/\\|?*\x00-\x1F{}]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/--+/g, "-")
    .replace(/__+/g, "_")
    .replace(/[-_]+/g, (m) => m[0])
    .trim()
    .replace(/^[.\-_ ]+/g, "")
    .replace(/[.\-_ ]+$/g, "");

  if (hadLeadingDot && body) {
    body = `_${body}`;
  }

  if (!body || body === "." || body === "..") {
    body = fallback;
  }

  if (WINDOWS_RESERVED_FILE_NAMES.has(body.split(".")[0].toUpperCase())) {
    body = body.replace(/^([^.]+)/, "$1-file");
  }

  return shortenDownloadPathSegment(hasAtPrefix ? `@${body}` : body);
}

export const cleanupPath = (path) => {
  const normalizedPath = (path ?? "").toString().replace(/\\+/g, "/").trim();

  if (!normalizedPath) return "";

  const segments = normalizedPath.split("/").filter(Boolean);
  if (!segments.length) return "";

  return segments
    .map((segment, index) => {
      const isLastSegment = index === segments.length - 1;
      const stem = isLastSegment
        ? splitTrailingExtension(segment).stem
        : segment;
      return cleanDownloadPathSegment(
        stem,
        isLastSegment ? "download" : "unknown",
      );
    })
    .filter(Boolean)
    .join("/");
};

function sanitizeDownloadFilename(filename) {
  const normalizedFilename = (filename ?? "")
    .toString()
    .replace(/\\+/g, "/")
    .trim();

  if (!normalizedFilename) return "download";

  const segments = normalizedFilename.split("/").filter(Boolean);
  const lastSegment = segments.pop() || "download";
  const { stem, extension } = splitTrailingExtension(lastSegment);
  const cleanedSegments = segments.map(segment => cleanDownloadPathSegment(segment, "unknown"));
  cleanedSegments.push(`${cleanDownloadPathSegment(stem || "download")}${extension}`);
  return cleanedSegments.join("/");
}

function getHttpUrls(value) {
  const candidates = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? [value]
      : [
          ...(value?.UrlList || []),
          ...(value?.urlList || []),
          ...(value?.url_list || []),
        ];
  return Array.from(
    new Set(candidates.filter((url) => url?.startsWith?.("http"))),
  );
}

function getFirstHttpUrl(value) {
  return getHttpUrls(value)[0] || null;
}

export function isAdaptiveGearName(value) {
  return /(?:^|_)adapt(?:_|$)/i.test(String(value || ""));
}

function isTikTokPlaybackGateway(url) {
  if (!url?.startsWith?.("http")) return false;
  try {
    return (
      new URL(url).hostname.endsWith("tiktok.com") &&
      new URL(url).pathname === "/aweme/v1/play/"
    );
  } catch {
    return false;
  }
}

const adaptiveAudioUrlsByToken = new Map();
const videoDetailHydrationPromises = new Map();

export function hydrateTikTokVideoDetail(videoId, authorId = "", options = {}) {
  const normalizedId = String(videoId || "").trim();
  if (!/^\d+$/.test(normalizedId)) return Promise.resolve(null);
  if (!options.refresh && videoDetailHydrationPromises.has(normalizedId)) {
    return videoDetailHydrationPromises.get(normalizedId);
  }
  const cacheResult = promise => {
    videoDetailHydrationPromises.set(normalizedId, promise);
    void promise.then(item => {
      if (!item && videoDetailHydrationPromises.get(normalizedId) === promise) videoDetailHydrationPromises.delete(normalizedId);
    });
    return promise;
  };

  const collection = getCollectionContext(window.location.pathname);
  if (collection) {
    const promise = collectCollectionItems({
      collectionId: collection.id,
      requestUrl: resolveCollectionRequest(collection.id),
      signal: options.signal,
      targetVideoId: normalizedId,
    }).then(items => items.find(item => String(item.id) === normalizedId) || null)
      .catch(error => {
        console.warn("[Download] collection-metadata-unavailable", { videoId: normalizedId, error: error.message });
        return null;
      });
    return cacheResult(promise);
  }

  const normalizedAuthor = String(authorId || "")
    .replace(/^@/, "")
    .trim();
  const path = normalizedAuthor
    ? `/@${encodeURIComponent(normalizedAuthor)}/video/${normalizedId}`
    : `/@_/video/${normalizedId}`;
  const dramaId = getShortDramaId(window.location.pathname);
  const observedRequest = dramaId
    ? findShortDramaRequest(dramaId, performance.getEntriesByType?.("resource") || [], window.location.origin)
    : null;
  const episodeRequest = observedRequest ? new URL(observedRequest) : null;
  const episodeNumber = Number(options.episodeNumber);
  if (episodeRequest && Number.isInteger(episodeNumber) && episodeNumber > 0) {
    const count = Math.max(1, Math.min(100, Number(episodeRequest.searchParams.get("count")) || 24));
    episodeRequest.searchParams.set("cursor", String(Math.floor((episodeNumber - 1) / count) * count));
  }
  const promise = fetch(episodeRequest || new URL(path, window.location.origin), {
    credentials: "include",
    signal: options.signal,
  })
    .then(async (response) => {
      if (!response.ok) return null;
      if (episodeRequest) {
        const payload = await response.json();
        return payload?.itemList?.find(item => String(item?.id || "") === normalizedId) || null;
      }
      return response.text();
    })
    .then((html) => {
      if (!html) return null;
      if (episodeRequest) return String(html.id || "") === normalizedId ? html : null;
      const documentNode = new DOMParser().parseFromString(html, "text/html");
      const script = documentNode.getElementById(
        "__UNIVERSAL_DATA_FOR_REHYDRATION__",
      );
      if (!script?.textContent) return null;
      const item = JSON.parse(script.textContent)?.__DEFAULT_SCOPE__?.[
        "webapp.video-detail"
      ]?.itemInfo?.itemStruct;
      return String(item?.id || "") === normalizedId ? item : null;
    })
    .catch((error) => {
      if (AppState.debug.active) {
        console.warn("Failed to hydrate TikTok video quality metadata", error);
      }
      return null;
    });
  return cacheResult(promise);
}

function getAdaptivePlaybackToken(url) {
  if (!url?.startsWith?.("http")) return null;

  try {
    return new URL(url).searchParams.get("l") || null;
  } catch {
    return null;
  }
}

function rememberAdaptiveAudioUrl(url, startTime = 0) {
  if (!url?.includes?.("/media-audio-")) return false;
  const token = getAdaptivePlaybackToken(url);
  if (!token) return false;
  const candidates = adaptiveAudioUrlsByToken.get(token) || [];
  if (candidates.some((candidate) => candidate.url === url)) return false;
  candidates.push({ url, startTime: Number(startTime) || 0 });
  adaptiveAudioUrlsByToken.set(token, candidates);
  return true;
}

function indexAdaptiveAudioResources() {
  try {
    const entries = performance.getEntriesByType?.("resource") || [];
    entries.forEach((entry) =>
      rememberAdaptiveAudioUrl(entry?.name, entry?.startTime),
    );
  } catch {}
}

indexAdaptiveAudioResources();

try {
  const observer = new PerformanceObserver((list) => {
    let changed = false;
    list.getEntries().forEach((entry) => {
      changed =
        rememberAdaptiveAudioUrl(entry?.name, entry?.startTime) || changed;
    });
    if (changed && AppState.downloadPreferences.experimentalHd) {
      requestAnimationFrame(() => displayFoundUrls({ forced: true }));
    }
  });
  observer.observe({ type: "resource", buffered: true });
} catch {}

export function findAdaptiveAudioUrl(videoUrl) {
  indexAdaptiveAudioResources();
  const token = getAdaptivePlaybackToken(videoUrl);
  const candidates = token ? adaptiveAudioUrlsByToken.get(token) || [] : [];
  if (!candidates.length) return null;

  let videoPath = "";
  try {
    videoPath = new URL(videoUrl).pathname.replace(/\/media-video-[^/]+\/$/, "");
  } catch {}
  const sameMediaPathCandidates = videoPath
    ? candidates.filter((candidate) => {
        try {
          return (
            new URL(candidate.url).pathname.replace(
              /\/media-audio-[^/]+\/$/,
              "",
            ) === videoPath
          );
        } catch {
          return false;
        }
      })
    : [];
  if (!sameMediaPathCandidates.length) return null;

  const videoEntry = (performance.getEntriesByType?.("resource") || []).find(
    (entry) => entry?.name === videoUrl,
  );
  if (!videoEntry) return sameMediaPathCandidates.at(-1)?.url || null;

  return [...sameMediaPathCandidates].sort(
    (left, right) =>
      Math.abs(left.startTime - videoEntry.startTime) -
      Math.abs(right.startTime - videoEntry.startTime),
  )[0]?.url || null;
}

function getRenditionResolutionHint(rendition) {
  const width = Number(rendition.width) || 0;
  const height = Number(rendition.height) || 0;
  const explicitShortEdge = width && height ? Math.min(width, height) : 0;
  const label = `${rendition.gearName || ""} ${rendition.definition || ""}`;
  const labelResolution = Math.max(
    0,
    ...Array.from(label.matchAll(/(?:^|\D)(\d{3,4})(?:p|\D|$)/gi), (match) =>
      Number(match[1]),
    ),
  );

  return {
    shortEdge: explicitShortEdge || labelResolution,
    pixelArea: width * height,
  };
}

function getListedAudioUrl(video) {
  const best = [...(video?.bitrateAudioInfo || [])].sort(
    (left, right) => (Number(right?.Bitrate) || 0) - (Number(left?.Bitrate) || 0),
  )[0];
  const urls = best?.UrlList;
  const candidates = Array.isArray(urls)
    ? urls
    : [urls?.MainUrl, urls?.BackupUrl, urls?.FallbackUrl];
  return candidates.find((url) => /^https?:\/\//i.test(url || "")) || null;
}

export function getVideoRenditions(...videos) {
  const renditions = videos.filter(Boolean).flatMap((video) => {
    const listedAudioUrl = getListedAudioUrl(video);
    const playUrls = Array.from(
      new Set([
        ...getHttpUrls(video.playAddr),
        ...getHttpUrls(video.PlayAddrStruct),
      ]),
    );
    const downloadUrls = getHttpUrls(video.downloadAddr);
    const playUrl = playUrls[0] || null;
    const downloadUrl = downloadUrls[0] || null;
    const bitrateRenditions = (video.bitrateInfo || []).map((entry) => {
      const urls = getHttpUrls(entry?.PlayAddr);
      const gatewayUrl = urls.find(isTikTokPlaybackGateway) || null;
      const cdnUrl = urls.find((url) => !isTikTokPlaybackGateway(url)) || null;
      const gearName = entry?.GearName || null;
      const isStandardSource =
        urls.some((url) => playUrls.includes(url)) ||
        urls.some((url) => downloadUrls.includes(url));
      const isAdaptiveSource = isAdaptiveGearName(gearName);
      const audioUrl = !isAdaptiveSource
        ? null
        : gatewayUrl
          ? listedAudioUrl
          : findAdaptiveAudioUrl(cdnUrl) || listedAudioUrl;
      const url = isAdaptiveSource
        ? gatewayUrl || cdnUrl
        : cdnUrl || gatewayUrl;
      const audioStatus =
        isStandardSource || /^normal(?:_|$)/i.test(gearName || "")
          ? "muxed"
          : isAdaptiveSource
            ? gatewayUrl
              ? "muxed"
              : audioUrl
              ? "separate"
              : "video-only"
            : "unknown";

      return {
        url,
        bitrate: Number(entry?.Bitrate) || 0,
        width: Number(entry?.PlayAddr?.Width) || 0,
        height: Number(entry?.PlayAddr?.Height) || 0,
        dataSize: Number(entry?.PlayAddr?.DataSize) || 0,
        definition: gearName,
        gearName,
        codecType: entry?.CodecType || null,
        audioStatus,
        audioUrl,
        gatewayUrl,
        cdnUrl,
        urlKey: entry?.PlayAddr?.UrlKey || null,
        uri: entry?.PlayAddr?.Uri || null,
        isAdaptive: isAdaptiveSource,
        experimentalOnly: isAdaptiveSource,
        deliveryMethod: gatewayUrl
          ? isTikTokPlaybackGateway(url)
            ? "tiktok-gateway-muxed"
            : "direct-muxed"
          : audioUrl
            ? "client-remux"
            : isAdaptiveSource
              ? "video-only"
              : "direct-muxed",
        sourcePriority: 3,
      };
    });

    return [
      ...bitrateRenditions,
      {
        url: playUrl,
        bitrate: Number(video.bitrate) || 0,
        width: Number(video.width) || 0,
        height: Number(video.height) || 0,
        dataSize: Number(video.dataSize) || 0,
        definition: video.definition || video.ratio || null,
        audioStatus: "muxed",
        sourcePriority: 2,
      },
      ...playUrls
        .filter((url) => url !== playUrl)
        .map((url) => ({
          url,
          bitrate: Number(video.bitrate) || 0,
          width:
            Number(video.PlayAddrStruct?.Width) || Number(video.width) || 0,
          height:
            Number(video.PlayAddrStruct?.Height) || Number(video.height) || 0,
          dataSize:
            Number(video.PlayAddrStruct?.DataSize) || Number(video.size) || 0,
          definition: video.definition || video.ratio || null,
          codecType: video.codecType || null,
          audioStatus: "muxed",
          deliveryMethod: isTikTokPlaybackGateway(url)
            ? "tiktok-gateway-muxed"
            : "direct-muxed",
          sourcePriority: isTikTokPlaybackGateway(url) ? 2 : 1,
        })),
      {
        url: downloadUrl,
        bitrate: Number(video.bitrate) || 0,
        width: Number(video.width) || 0,
        height: Number(video.height) || 0,
        dataSize: Number(video.dataSize) || 0,
        definition: video.definition || video.ratio || null,
        audioStatus: "muxed",
        sourcePriority: 1,
      },
    ];
  });

  const sortedRenditions = renditions
    .filter(
      (rendition) =>
        rendition.url &&
        rendition.audioStatus !== "video-only" &&
        (!rendition.experimentalOnly ||
          AppState.downloadPreferences.experimentalHd) &&
        (rendition.audioStatus !== "separate" ||
          AppState.downloadPreferences.experimentalHd),
    )
    .sort((left, right) => {
      const getAudioConfidence = (rendition) =>
        rendition.audioStatus === "muxed" ||
        rendition.audioStatus === "separate"
          ? 2
          : 1;
      const leftResolution = getRenditionResolutionHint(left);
      const rightResolution = getRenditionResolutionHint(right);

      return (
        getAudioConfidence(right) - getAudioConfidence(left) ||
        rightResolution.shortEdge - leftResolution.shortEdge ||
        rightResolution.pixelArea - leftResolution.pixelArea ||
        right.bitrate - left.bitrate ||
        right.dataSize - left.dataSize ||
        right.sourcePriority - left.sourcePriority
      );
    });
  const seenUrls = new Set();

  return sortedRenditions
    .filter((rendition) => {
      if (seenUrls.has(rendition.url)) return false;
      seenUrls.add(rendition.url);
      return true;
    })
    .map((rendition) => {
      const resolution = getRenditionResolutionHint(rendition).shortEdge;
      return {
        ...rendition,
        qualityLabel: resolution >= 1080 ? "HD" : "SD",
        qualityTier: resolution >= 1080 ? "hd" : "sd",
        resolutionLabel: resolution ? `${resolution}p` : null,
      };
    });
}

export function getBestVideoRendition(...videos) {
  return (
    getVideoRenditions(...videos).find(
      (rendition) => !rendition.experimentalOnly,
    ) || null
  );
}

export function canDownloadPhotoAsVideo(media) {
  return !!(media?.isImage && media.imagePostImages?.some(Boolean) && /^https?:\/\//i.test(media.musicUrl || ""));
}

async function encodePhotoSlideshow(imageUrls, audioUrl, onProgress) {
  const fetchOk = async (url) => {
    const response = await fetch(url);
    if (!response.ok) {
      const error = new Error(`Photo video source fetch failed (${response.status})`);
      error.code = "ERR_PHOTO_VIDEO_FETCH";
      throw error;
    }
    return response.blob();
  };
  onProgress?.({ phase: "fetch", progress: null });
  const [audioBlob, ...imageBlobs] = await Promise.all([fetchOk(audioUrl), ...imageUrls.map(fetchOk)]);
  const bitmaps = await Promise.all(imageBlobs.map((blob) => createImageBitmap(blob)));
  const audioContext = new OfflineAudioContext(2, 1, 44100);
  const audioBuffer = await audioContext.decodeAudioData(await audioBlob.arrayBuffer());

  // Even dimensions are required by H.264; cap the long edge to keep encoding fast.
  const scale = Math.min(1, 1920 / Math.max(...bitmaps.map((bitmap) => Math.max(bitmap.width, bitmap.height))));
  const width = Math.round((bitmaps[0].width * scale) / 2) * 2;
  const height = Math.round((bitmaps[0].height * scale) / 2) * 2;
  const videoCodec = await getFirstEncodableVideoCodec(["avc", "vp9", "av1", "hevc"], { width, height });
  const audioCodec = await getFirstEncodableAudioCodec(["aac", "opus"]);
  if (!videoCodec || !audioCodec) {
    const error = new Error("This browser cannot encode video with audio");
    error.code = "ERR_PHOTO_VIDEO_UNSUPPORTED";
    throw error;
  }

  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d");
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  const videoSource = new CanvasSource(canvas, { codec: videoCodec, bitrate: QUALITY_HIGH, keyFrameInterval: 2 });
  const audioSource = new AudioBufferSource({ codec: audioCodec, bitrate: QUALITY_HIGH });
  output.addVideoTrack(videoSource, { frameRate: 1 });
  output.addAudioTrack(audioSource);
  await output.start();

  onProgress?.({ phase: "mux", progress: 0 });
  const duration = audioBuffer.duration;
  const perImage = duration / bitmaps.length;
  // One frame per second keeps the file small while every image gets its exact share of the sound.
  const frameCount = Math.max(bitmaps.length, Math.ceil(duration));
  for (let frame = 0; frame < frameCount; frame += 1) {
    const timestamp = (frame / frameCount) * duration;
    const bitmap = bitmaps[Math.min(bitmaps.length - 1, Math.floor(timestamp / perImage))];
    const fit = Math.min(width / bitmap.width, height / bitmap.height);
    context.fillStyle = "#000";
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, (width - bitmap.width * fit) / 2, (height - bitmap.height * fit) / 2, bitmap.width * fit, bitmap.height * fit);
    await videoSource.add(timestamp, duration / frameCount);
    onProgress?.({ phase: "mux", progress: (frame + 1) / (frameCount + 1) });
  }
  await audioSource.add(audioBuffer);
  await output.finalize();
  bitmaps.forEach((bitmap) => bitmap.close());
  return new Blob([target.buffer], { type: "video/mp4" });
}

export async function downloadPhotoPostAsVideo(media, onProgress = null) {
  if (!canDownloadPhotoAsVideo(media)) {
    const error = new Error("This photo post has no sound to combine");
    error.code = "ERR_PHOTO_VIDEO_UNAVAILABLE";
    throw error;
  }
  const blob = await encodePhotoSlideshow(media.imagePostImages.filter(Boolean), media.musicUrl, onProgress);
  const filename = getDownloadFilePath({ ...media, isImage: false, imagePostImages: [] }, { options: { quality: "SD" } });
  const blobUrl = URL.createObjectURL(blob);
  try {
    onProgress?.({ phase: "save", progress: 0 });
    await downloadURLToDisk(blobUrl, filename, { allowFailureModal: false, maxRetries: 1 });
    onProgress?.({ phase: "save", progress: 1 });
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
  return true;
}

export function getPreferredExperimentalHdSource(media) {
  if (!media || media.isImage) return null;
  const width = Number(media.videoWidth) || 0;
  const height = Number(media.videoHeight) || 0;
  const standardShortEdge = width && height ? Math.min(width, height) : 0;
  return (media.videoSources || []).find(source => {
    if (!source.experimentalOnly || source.audioStatus === "video-only" ||
      source.deliveryMethod !== "tiktok-gateway-muxed" && !source.audioUrl) return false;
    const sourceWidth = Number(source.width) || 0;
    const sourceHeight = Number(source.height) || 0;
    const shortEdge = sourceWidth && sourceHeight ? Math.min(sourceWidth, sourceHeight) : 0;
    if (source.qualityTier !== "hd" && shortEdge < 1080) return false;
    if (!standardShortEdge || !shortEdge) return true;
    return shortEdge > standardShortEdge || shortEdge === standardShortEdge && sourceWidth * sourceHeight > width * height;
  }) || null;
}

async function remuxAdaptiveVideoAndAudio(
  videoBlob,
  audioBlob,
  onProgress = null,
) {
  const formats = [new Mp4InputFormat()];
  const videoInput = new Input({
    formats,
    source: new BlobSource(videoBlob),
  });
  const audioInput = new Input({
    formats,
    source: new BlobSource(audioBlob),
  });

  try {
    const videoTrack = await videoInput.getPrimaryVideoTrack();
    const audioTrack = await audioInput.getPrimaryAudioTrack();
    if (!videoTrack || !audioTrack) {
      throw new Error("Adaptive HD tracks are incomplete");
    }

    const [videoDuration, audioDuration] = await Promise.all([
      videoTrack.computeDuration(),
      audioTrack.computeDuration(),
    ]);
    const durationTolerance = Math.max(1, videoDuration * 0.01);
    if (Math.abs(videoDuration - audioDuration) > durationTolerance) {
      throw new Error("Adaptive HD tracks do not belong to the same video");
    }

    const videoCodec = await videoTrack.getCodec();
    const audioCodec = await audioTrack.getCodec();
    const videoConfig = await videoTrack.getDecoderConfig();
    const audioConfig = await audioTrack.getDecoderConfig();
    if (!videoCodec || !audioCodec || !videoConfig || !audioConfig) {
      throw new Error("Adaptive HD track metadata is unsupported");
    }

    const videoSource = new EncodedVideoPacketSource(videoCodec);
    const audioSource = new EncodedAudioPacketSource(audioCodec);
    const target = new BufferTarget();
    const output = new Output({
      format: new Mp4OutputFormat(),
      target,
    });
    output.addVideoTrack(videoSource);
    output.addAudioTrack(audioSource);
    await output.start();

    const videoIterator = new EncodedPacketSink(videoTrack)
      .packets()
      [Symbol.asyncIterator]();
    const audioIterator = new EncodedPacketSink(audioTrack)
      .packets()
      [Symbol.asyncIterator]();
    let videoNext = await videoIterator.next();
    let audioNext = await audioIterator.next();
    const firstTimestamp = Math.min(
      await videoTrack.getFirstTimestamp(),
      await audioTrack.getFirstTimestamp(),
      0,
    );
    const timestampOffset = -firstTimestamp;
    let firstVideoPacket = true;
    let firstAudioPacket = true;
    const totalDuration = Math.max(videoDuration, audioDuration, 0.001);
    let lastReportedProgress = -1;

    while (!videoNext.done || !audioNext.done) {
      const takeVideo =
        !videoNext.done &&
        (audioNext.done ||
          videoNext.value.timestamp <= audioNext.value.timestamp);

      if (takeVideo) {
        const packet = timestampOffset
          ? videoNext.value.clone({
              timestamp: videoNext.value.timestamp + timestampOffset,
            })
          : videoNext.value;
        await videoSource.add(
          packet,
          firstVideoPacket ? { decoderConfig: videoConfig } : undefined,
        );
        firstVideoPacket = false;
        videoNext = await videoIterator.next();
      } else {
        const packet = timestampOffset
          ? audioNext.value.clone({
              timestamp: audioNext.value.timestamp + timestampOffset,
            })
          : audioNext.value;
        await audioSource.add(
          packet,
          firstAudioPacket ? { decoderConfig: audioConfig } : undefined,
        );
        firstAudioPacket = false;
        audioNext = await audioIterator.next();
      }

      const nextTimestamp = Math.min(
        videoNext.done ? Infinity : videoNext.value.timestamp,
        audioNext.done ? Infinity : audioNext.value.timestamp,
      );
      const muxProgress = Number.isFinite(nextTimestamp)
        ? Math.min(1, Math.max(0, nextTimestamp / totalDuration))
        : 1;
      const roundedProgress = Math.floor(muxProgress * 100);
      if (roundedProgress !== lastReportedProgress) {
        lastReportedProgress = roundedProgress;
        onProgress?.({ phase: "mux", progress: muxProgress });
      }
    }

    await output.finalize();
    if (!target.buffer) throw new Error("Adaptive HD mux produced no output");
    return new Blob([target.buffer], { type: "video/mp4" });
  } finally {
    videoInput.dispose();
    audioInput.dispose();
  }
}

export function getSrcById(id) {
  // Helper to extract video URL from various item structures
  const extractVideoUrl = (item) => {
    if (!item) return null;

    // 1) Prefer the highest-resolution explicit rendition.
    const bestRendition = getBestVideoRendition(item.video);
    if (bestRendition) {
      return bestRendition.url;
    }

    // 2) Direct URL on item (some fiber structures)
    if (item.url?.startsWith?.("http")) {
      return item.url;
    }

    // 3) Stories: imagePost structure for slideshows
    if (item.imagePost?.images?.[0]?.imageURL?.urlList?.[0]) {
      return item.imagePost.images[0].imageURL.urlList[0];
    }

    return null;
  };

  try {
    const item = Object.values(AppState.allItemsEverSeen)
      .flat()
      .find((item) => item.id == id);
    const url = extractVideoUrl(item);
    if (url) return url;
  } catch (error) {
    if (AppState.debug.active)
      console.warn("Error in getting src by id (AppState)", error);
  }

  try {
    const defaultScope = window?.__$UNIVERSAL_DATA$__?.__DEFAULT_SCOPE__;
    const videoDetail = defaultScope?.["webapp.video-detail"];
    const videoItem = videoDetail?.itemInfo?.itemStruct;
    if (videoItem?.id == id) {
      const url = extractVideoUrl(videoItem);
      if (url) return url;
    }
  } catch (error) {
    if (AppState.debug.active)
      console.warn("Error in getting src by id (UNIVERSAL_DATA)", error);
  }

  try {
    const video = window?.MultiMediaPreloader?.preloader?.video;
    const offsetParent = video?.offsetParent;
    if (offsetParent) {
      const fiberKey = Object.keys(offsetParent).find((k) =>
        k.startsWith("__reactFiber$"),
      );
      const fiberNode = offsetParent[fiberKey];
      const fiberItem = fiberNode?.child?.pendingProps;
      if (AppState.debug.active) console.log("Fiber Item:", fiberItem?.id, id);

      if (fiberItem?.id == id) {
        const url = extractVideoUrl(fiberItem);
        if (url) return url;
      }

      if (AppState.debug.active && fiberItem?.id == id) {
        console.warn(
          "reactFiber No valid video source found in fiber item",
          fiberItem.id,
          id,
          fiberItem,
        );
      }
    }
  } catch (error) {
    if (AppState.debug.active)
      console.warn(
        "reactFiber Error in getting src by id (React Fiber)",
        error,
      );
  }

  // Stories fallback: try to get from DivStoriesPlayer containers
  try {
    // Traverse fiber structure to find item data
    const findItemInObject = (obj, depth = 0, maxDepth = 10) => {
      if (!obj || typeof obj !== "object" || depth > maxDepth) return null;

      // Check if this object itself looks like an item
      if (
        typeof obj.id === "string" &&
        obj.id.length > 5 &&
        (obj.video || obj.imagePost || obj.author || obj.desc !== undefined)
      ) {
        return obj;
      }

      // Check for .item property
      if (
        obj.item &&
        typeof obj.item === "object" &&
        typeof obj.item.id === "string"
      ) {
        return obj.item;
      }

      // Recurse into props
      if (obj.props) {
        const found = findItemInObject(obj.props, depth + 1, maxDepth);
        if (found) return found;
      }

      // Recurse into children
      if (Array.isArray(obj.children)) {
        for (const child of obj.children) {
          const found = findItemInObject(child, depth + 1, maxDepth);
          if (found) return found;
        }
      } else if (obj.children && typeof obj.children === "object") {
        const found = findItemInObject(obj.children, depth + 1, maxDepth);
        if (found) return found;
      }

      return null;
    };

    const storiesContainers = document.querySelectorAll(
      '[class*="DivStoriesPlayer"]',
    );
    for (const container of storiesContainers) {
      const fiberKey = Object.keys(container).find((k) =>
        k.startsWith("__reactFiber$"),
      );
      if (!fiberKey) continue;

      const fiber = container[fiberKey];
      const storyItem =
        findItemInObject(fiber?.pendingProps) ||
        findItemInObject(fiber?.memoizedProps);

      if (storyItem?.id == id) {
        const url = extractVideoUrl(storyItem);
        if (url) return url;
      }
    }
  } catch (error) {
    if (AppState.debug.active)
      console.warn("Error in getting src by id (Stories)", error);
  }

  if (AppState.debug.active)
    console.warn("reactFiber No valid video source found for ID:", id);
  return null;
}

export function getCurrentPlayingArticle() {
  const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 0;
  const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 0;
  const videos = Array.from(document.querySelectorAll("video"))
    .map(video => {
      const rect = video.getBoundingClientRect();
      const width = Math.max(0, Math.min(rect.right, viewportWidth) - Math.max(rect.left, 0));
      const height = Math.max(0, Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0));
      return { video, area: width * height };
    })
    .filter(candidate => candidate.area > 0)
    .sort((left, right) => Number(!right.video.paused && !right.video.ended) - Number(!left.video.paused && !left.video.ended) || right.area - left.area);
  const getRoot = element => element?.closest('article,[data-e2e="feed-video"],[data-e2e="browse-video"]') ||
    element?.closest('[class*="DivPlayerContainer"],[class*="DivStoriesPlayer"]');
  if (videos.length) return getRoot(videos[0].video) || videos[0].video.parentElement;

  const progressBar = document.querySelector(
    'div[role="slider"][aria-valuenow]:not([aria-valuenow="0"])',
  );
  if (progressBar && getRoot(progressBar)) return getRoot(progressBar);

  const unmuted = document.querySelector(
    'div[data-e2e="video-sound"][aria-pressed="true"]',
  );
  if (unmuted) {
    return getRoot(unmuted) || null;
  }
  if (AppState.debug.active)
    console.warn("ttkdebugger: No playing article found");
  return null;
}

export function getUsernameFromPlayingArticle() {
  return getPostInfoFrom(getCurrentPlayingArticle(), {
    origin: "getUsernameFromPlayingArticle",
  })?.username;
}

export function expectSmallViewer() {
  try {
    const path = window.location.pathname;

    // Remove trailing slashes
    const cleanPath = path.replace(/\/+$/, "");

    // Split and filter path segments
    const parts = cleanPath.split("/").filter(Boolean);

    // Root or profile (e.g. "/")
    if (parts.length === 0) {
      return false;
    }
    if (parts.length > 1 && parts[0].startsWith("@")) return false;
    // Everything else (e.g. "/@user/video-id", "/explore", etc.)
    return true;
  } catch (error) {
    if (AppState.debug.active)
      console.warn("Invalid URL in isExploreItemFromUrl", error);
    return false;
  }
}

export function getVideoUsernameFromAllDirectLinks(videoId) {
  try {
    const match = AppState.allDirectLinks?.find(
      (item) => item.videoId === videoId,
    );
    return match?.authorId || null;
  } catch (error) {
    if (AppState.debug.active)
      console.warn("Failed to get username from allDirectLinks", error);
    return null;
  }
}

function getPostListContext(options) {
  // Strategy A: user-post-item-list
  let list = document.querySelector('[data-e2e="user-post-item-list"]');
  if (list) {
    const items = list.querySelectorAll('[data-e2e="user-post-item"]');
    if (items.length > 0) {
      console.log(`ETTVD_INFO_DEBUG strategy-user-post-list`);
      return { list, items, strategy: "user-post-list" };
    }
  }

  // Strategy B: challenge-item-list
  list = document.querySelector('[data-e2e="challenge-item-list"]');
  if (list) {
    const items = list.querySelectorAll('[data-e2e="challenge-item"]');
    if (items.length > 0) {
      console.log(
        `ETTVD_INFO_DEBUG-${options?.origin} strategy-challenge-list`,
      );
      return { list, items, strategy: "challenge-list" };
    }
  }

  // Strategy C: explore-item-list
  list = document.querySelector('[data-e2e="explore-item-list"]');
  if (list) {
    const items = list.querySelectorAll('[data-e2e="explore-item"]');
    if (items.length > 0) {
      console.log(`ETTVD_INFO_DEBUG-${options?.origin} strategy-explore-list`);
      return { list, items, strategy: "explore-list" };
    }
  }

  // Strategy D: reposts-item-list
  list = document.querySelector('[data-e2e="user-repost-item-list"]');
  if (list) {
    const items = list.querySelectorAll('[data-e2e="user-repost-item"]');
    if (items.length > 0) {
      console.log(`ETTVD_INFO_DEBUG-${options?.origin} user-repost-item`);
      return { list, items, strategy: "repost-list" };
    }
  }

  // Strategy E: liked-item-list
  list = document.querySelector('[data-e2e="user-liked-item-list"]');
  if (list) {
    const items = list.querySelectorAll('[data-e2e="user-liked-item"]');
    if (items.length > 0) {
      console.log(`ETTVD_INFO_DEBUG-${options?.origin} user-liked-item`);
      return { list, items, strategy: "liked-list" };
    }
  }

  // Strategy F: favorites-item-list
  list = document.querySelector('[data-e2e="favorites-item-list"]');
  if (list) {
    const items = list.querySelectorAll('[data-e2e="favorites-item"]');
    if (items.length > 0) {
      console.log(`ETTVD_INFO_DEBUG-${options?.origin} favorites-item`);
      return { list, items, strategy: "favorites-list" };
    }
  }

  // Strategy G: collection-item-list
  list = document.querySelector('[data-e2e="collection-item-list"]');
  if (list) {
    const items = list.querySelectorAll('[data-e2e="collection-item"]');
    if (items.length > 0) {
      console.log(`ETTVD_INFO_DEBUG-${options?.origin} collection-item`);
      return { list, items, strategy: "collection-list" };
    }
  }

  return { list: null, items: [], strategy: null };
}

export function listScrollingCompleted() {
  const { list, items } = getPostListContext();
  if (!list || items.length === 0) return true;

  const lastItem = items[items.length - 1];
  const rect = lastItem.getBoundingClientRect();

  const isInViewport =
    rect.top >= 0 &&
    rect.bottom <=
      (window.innerHeight || document.documentElement.clientHeight);

  const fullyLoaded =
    list.scrollHeight - list.scrollTop <= list.clientHeight + 5;

  return isInViewport && fullyLoaded && !isSpinnerInPostListParentVisible();
}

function computeScrollDone() {
  const { list, items } = getPostListContext();
  if (!list || !items?.length) return false;

  const lastItem = items[items.length - 1];
  const rect = lastItem.getBoundingClientRect();

  const isInViewport =
    rect.top >= 0 &&
    rect.bottom <=
      (window.innerHeight || document.documentElement.clientHeight);

  const fullyLoaded =
    list.scrollHeight - list.scrollTop <= list.clientHeight + 5;

  return isInViewport && fullyLoaded && !isSpinnerInPostListParentVisible();
}

export function scrollToLastUserPost() {
  if (
    AppState.downloadPreferences.autoScrollMode != "always" ||
    listScrollingCompleted()
  ) {
    if (AppState.debug.active)
      console.warn("❌ Cannot scroll the list — not available or disabled.");
    return;
  }

  const { items } = getPostListContext();
  const lastItem = items[items.length - 1];
  lastItem?.scrollIntoView({ behavior: "smooth", block: "center" });
}

/**
 * Finds the spinner <svg> inside the parent of the user post list
 * and returns true if it's visible in the viewport.
 */
function isSpinnerInPostListParentVisible() {
  const postList = document.querySelector('[data-e2e="user-post-item-list"]');
  if (!postList || !postList.parentElement) return false;

  const spinner = postList.parentElement.querySelector(
    'svg[class*="SvgContainer"]',
  );
  return spinner ? isElementInViewport(spinner) : false;
}

function isElementInViewport(el) {
  const rect = el.getBoundingClientRect();
  return rect.top < window.innerHeight && rect.bottom > 0;
}

export function detectScrollEnd(onEnd, wait = 10 * 1000) {
  const { items: initialItems } = getPostListContext();
  const initialCount = initialItems.length;

  setTimeout(() => {
    const { items: currentItems } = getPostListContext();
    const newCount = currentItems.length;

    const spinnerVisible = isSpinnerInPostListParentVisible();
    const scrollEnded = listScrollingCompleted();
    if (newCount === initialCount && !spinnerVisible && scrollEnded) {
      console.log("✅ Scroll ended — no new posts and no parent spinner.");
      onEnd?.();
    } else {
      if (spinnerVisible) {
        console.log("⏳ Still loading — spinner in parent is visible.");
      } else {
        console.log("🔁 More items loaded — keep scrolling.");
      }
    }
  }, wait);
}

export function isVideoAd(videoEl) {
  if (!videoEl) return false;

  // Climb up to the post container
  let el = videoEl;
  while (el && el.getAttribute("data-e2e") !== "feed-video") {
    el = el.parentElement;
  }
  if (!el) return false;

  // Look for the word "Sponsored" somewhere in author/metadata area
  const sponsoredTextNode = Array.from(el.querySelectorAll("*")).find(
    (node) => node.textContent?.trim().toLowerCase() === "sponsored",
  );

  // Also catch common marketing terms in description or music link
  const descText =
    el.querySelector('[data-e2e="video-desc"]')?.textContent?.toLowerCase() ||
    "";
  const musicText =
    el.querySelector('[data-e2e="video-music"]')?.textContent?.toLowerCase() ||
    "";

  const keywords = ["sponsored", "promoted", "partnered"];
  const containsAdKeywords = keywords.some(
    (k) => descText.includes(k) || musicText.includes(k),
  );

  // Additional fallback: links in author anchor
  const authorLink =
    el.querySelector('[data-e2e="video-author-uniqueid"]')?.closest("a")
      ?.href || "";
  const hasExternalAdUtm =
    /utm_source=|utm_campaign=|discount|ref|ttclid/i.test(authorLink);

  return Boolean(sponsoredTextNode || containsAdKeywords || hasExternalAdUtm);
}

export function canClickNextButton() {
  // Primary selector
  const buttons = document.querySelectorAll(
    "button.TUXButton--capsule.action-item",
  );

  for (const btn of buttons) {
    const svgPath = btn.querySelector("svg path");
    if (svgPath?.getAttribute("d")?.includes("13.17-13.17")) {
      return true;
    }
  }

  // Fallback selector
  const fallback = document.querySelector('button[data-e2e="arrow-right"]');
  return !!fallback;
}

export function clickNextButton() {
  if (
    AppState.downloadPreferences.autoScrollMode == "off" ||
    !canClickNextButton()
  ) {
    if (AppState.debug.active)
      console.warn(
        "SWIPE UP❌ Cannot click swipe button — not available or disabled.",
        AppState.downloadPreferences.autoScrollMode,
        !canClickNextButton(),
      );
    return;
  }

  let target = null;

  // Try primary button
  const buttons = document.querySelectorAll(
    "button.TUXButton--capsule.action-item",
  );
  buttons.forEach((btn) => {
    const svgPath = btn.querySelector("svg path");
    if (svgPath?.getAttribute("d")?.includes("13.17-13.17")) {
      target = btn;
    }
  });

  // Fallback button if primary not found
  if (!target) {
    target = document.querySelector('button[data-e2e="arrow-right"]');
  }

  if (!target) {
    return;
  }

  const delay = Math.floor(Math.random() * 900) + 300;
  setTimeout(() => {
    target.click();
    if (AppState.debug.active)
      console.log("✅ SWIPE UP BUTTON CLICKED after", delay, "ms");
  }, delay);
}

function escapeCSV(value) {
  if (value == null) return '""';
  const str = String(value).replace(/"/g, '""').replace(/\r?\n/g, " ");
  return `"${str}"`; // Always wrap in double quotes
}

export function saveCSVFile(dataArray) {
  if (!dataArray.length) return;

  // Gather all unique keys across all objects
  const standardFields = ["filename", "filepath"];
  const internalFields = ["videoSources"];
  const dynamicFields = Array.from(
    new Set(dataArray.flatMap((item) => Object.keys(item))),
  ).filter(
    (key) =>
      !standardFields.includes(key) && !internalFields.includes(key),
  );

  const headers = ["index", ...dynamicFields.sort(), ...standardFields];

  const rows = dataArray.map((video) => {
    const filepath = getDownloadFilePath(video);
    const filename = filepath.split("/").pop();

    return headers
      .map((key) => {
        let value = "";

        if (key in video) {
          const v = video[key];
          value = Array.isArray(v) ? v.join(", ") : v;
        } else if (key === "filename") {
          value = filename;
        } else if (key === "filepath") {
          value = filepath;
        }

        return escapeCSV(value);
      })
      .join(",");
  });

  const csvContent = [headers.join(","), ...rows].join("\n");
  const blob = new Blob([csvContent], { type: "text/csv" });

  // Generate filename
  const date = new Date().toISOString().split("T")[0]; // yyyy-mm-dd
  const recordCount = dataArray.length;
  const authorIds = new Set(dataArray.map((v) => v.authorId));
  const sameAuthor = authorIds.size === 1 ? [...authorIds][0] : null;

  let filename = `video_export_${date}_${recordCount}_items`;
  if (sameAuthor) filename += `_${sameAuthor}`;
  filename += `.csv`;

  // Trigger download
  const blobUrl = URL.createObjectURL(blob);
  const filepath = `${
    AppState.downloadPreferences.folderName || DOWNLOAD_FOLDER_DEFAULT + "/"
  }${filename}`;
  sendBasicBlobDownloadRequest({
    blobUrl,
    filename: filepath,
    showFolderPicker: AppState.downloadPreferences.showFolderPicker,
  });
}

export function convertTikTokRawToMediaObject(tiktokRaw) {
  if (!tiktokRaw) return;
  const bestRendition = getBestVideoRendition(tiktokRaw);

  return {
    id: tiktokRaw.id,
    author: {
      authorId: tiktokRaw.teaParams?.author_id || null,
    },
    video: {
      playAddr: bestRendition?.url || tiktokRaw.url || null,
      duration: tiktokRaw.duration,
      bitrate: bestRendition?.bitrate || tiktokRaw.defaultBitrate,
      definition:
        bestRendition?.definition || tiktokRaw.defaultDefinition,
      width: bestRendition?.width || 0,
      height: bestRendition?.height || 0,
      volumeInfo: {
        Loudness: tiktokRaw.volumeInfo?.Loudness,
        Peak: tiktokRaw.volumeInfo?.Peak,
      },
      subtitleInfos: tiktokRaw.subtitleList || [],
    },

    stats: {
      playCount:
        tiktokRaw.metrics?._videoPlayHandleParams?.video_vv_history || null,
      diggCount:
        tiktokRaw.metrics?._videoPlayHandleParams?.video_like_history || null,
      commentCount:
        tiktokRaw.metrics?._videoPlayHandleParams?.video_comment_history ||
        null,
      shareCount:
        tiktokRaw.metrics?._videoPlayHandleParams?.video_share_history || null,
    },
    isAd: tiktokRaw.teaParams?.isAd || false,
    downloaderHasLowConfidence: true,
  };
}

export function buildVideoLinkMeta(media, index) {
  if (!media) return;
  const hashtags =
    media?.textExtra?.map((tag) => tag?.hashtagName).filter(Boolean) || [];
  const subtitles =
    media?.video?.subtitleInfos
      ?.map((sub) => sub?.LanguageCodeName)
      .filter(Boolean) || [];
  const cachedItem = AppState.allItemsEverSeen[media?.id];
  const videoSources = getVideoRenditions(
    media?.video,
    cachedItem?.video,
  );
  const bestRendition =
    videoSources.find((source) => !source.experimentalOnly) || null;
  const experimentalRendition =
    videoSources.find(
      (source) => source.experimentalOnly && source.qualityTier === "hd",
    ) || null;
  const directUrl = media?.url?.startsWith?.("http") ? media.url : null;

  if (directUrl && !videoSources.some((source) => source.url === directUrl)) {
    videoSources.push({
      url: directUrl,
      qualityLabel: "?",
      qualityTier: "unknown",
      sourcePriority: 0,
    });
  }

  // Extract video URL from various possible locations (including Stories)
  const extractUrl = () => {
    if (bestRendition) {
      return bestRendition.url;
    }
    // Direct URL on media (some fiber structures)
    if (media?.url?.startsWith?.("http")) {
      return media.url;
    }
    // Fallback to cover images
    return media?.video?.originCover || media?.video?.cover;
  };

  return {
    // Super required
    index,
    videoId: media?.id,
    url: extractUrl(),
    authorId:
      typeof media?.author == "string"
        ? media?.author
        : media?.author?.uniqueId,
    authorNickname:
      typeof media?.author == "string"
        ? media?.author
        : media?.author?.nickname,
    desc: media?.desc,
    isImage: Boolean(media.imagePost),
    // Extras
    hashtags,
    createTime: media?.createTime
      ? new Date(Number(media.createTime) * 1000)
      : "",
    imagePostImages: media?.imagePost?.images.map((it) =>
      it.imageURL.urlList?.at(0),
    ),
    duration: media?.video?.duration,
    videoRatio: media?.video?.ratio,
    videoBitrate: bestRendition?.bitrate || media?.video?.bitrate,
    definition: bestRendition?.definition || media?.video?.definition,
    videoWidth: bestRendition?.width || media?.video?.width || 0,
    videoHeight: bestRendition?.height || media?.video?.height || 0,
    qualityLabel: media.isImage
      ? null
      : bestRendition?.qualityLabel || "?",
    qualityTier: media.isImage
      ? null
      : bestRendition?.qualityTier || "unknown",
    resolutionLabel: media.isImage
      ? null
      : bestRendition?.resolutionLabel || null,
    observedMaxResolution: videoSources[0]?.resolutionLabel || null,
    observedMaxWidth: videoSources[0]?.width || 0,
    observedMaxHeight: videoSources[0]?.height || 0,
    observedMaxBitrate: videoSources[0]?.bitrate || 0,
    observedMaxCodec: videoSources[0]?.codecType || null,
    observedQualityScope: "TikTok delivery renditions observed in this session",
    standardSelectedResolution: bestRendition?.resolutionLabel || null,
    standardDeliveryMethod:
      bestRendition?.deliveryMethod || "direct-muxed",
    experimentalSelectedResolution:
      experimentalRendition?.resolutionLabel || null,
    experimentalDeliveryMethod:
      experimentalRendition?.deliveryMethod || null,
    creatorUploadCeilingStatus: "unknown",
    creatorUploadCeilingReason:
      "TikTok does not expose trusted creator-upload dimensions",
    videoSources,
    coverImage: media?.video?.cover,
    dynamicCover: media?.video?.dynamicCover,
    originCover: media?.video?.originCover,
    loudness: media?.video?.volumeInfo?.Loudness,
    peakVolume: media?.video?.volumeInfo?.Peak,
    musicTitle: media?.music?.title,
    musicAuthor: media?.music?.authorName,
    musicUrl: media?.music?.playUrl,
    subtitleLanguages: subtitles,
    location: media?.locationCreated,
    views: media?.stats?.playCount,
    likes: media?.stats?.diggCount,
    comments: media?.stats?.commentCount,
    shares: media?.stats?.shareCount,
    authorFollowers: media?.authorStats?.followerCount,
    authorLikesTotal: media?.authorStats?.heart,
    downloadTime: null,
    isAd: media?.isAd, // High confidence when true, false can be misleading.
    downloaderHasLowConfidence: media?.downloaderHasLowConfidence ?? false,
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DOWNLOAD_ACTION_CODES = {
  refreshPage: "ERR_REFRESH_PAGE",
  manualSave: "ERR_FALLBACK_MANUAL",
  skipFile: "ERR_SKIP_FILE",
  stopBatch: "ERR_STOP_BATCH",
  cancel: "ERR_CANCELLED_FAILED_DOWNLOAD",
};

function createDownloadActionError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isStopBatchError(error) {
  return [DOWNLOAD_ACTION_CODES.stopBatch, DOWNLOAD_ACTION_CODES.refreshPage].includes(error?.code);
}

let activeAccountBatch = null;
const downloadRecovery = new DownloadRecovery(() => sessionStorage, () => Date.now(), (operation, saves) => {
  if (operation?.context?.progressiveScope) new ProgressiveBatch(sessionStorage).recordChunk(operation, saves);
});

async function runRecoveryOperation(media, options, callback) {
  const reviewStopCount = AppState.ui?.reviewStopCount || 0;
  const result = await downloadRecovery.run(media, options, {
    url: window.location.href,
    preferences: JSON.parse(JSON.stringify(AppState.downloadPreferences)),
    scrapperDetails: JSON.parse(JSON.stringify(AppState.scrapperDetails)),
    progressiveScope: activeAccountBatch?.scope,
  }, callback);
  if (result !== false && result !== 0 && !result?.stopped && reviewStopCount === (AppState.ui?.reviewStopCount || 0)) scheduleReviewPopup();
  return result;
}

export function getProgressiveListCheckpoint(scope) {
  return new ProgressiveBatch(sessionStorage).read(scope);
}

async function forgetInterruptedDownloads(queue) {
  const interrupted = queue.filter(entry => entry.status === "pending");
  if (!interrupted.length) return;
  try { await forgetDownloads(getCurrentPageUsername(), detectCurrentTabName(), interrupted); }
  catch (error) { console.warn("[Download] history-unavailable", error.message); }
}

async function reconcileProgressiveChunk(store, scope) {
  const chunk = store.readChunk(scope);
  if (!chunk) return null;
  if (chunk.unsafe || chunk.saves.some(save => !Number.isInteger(save.downloadId))) {
    throw new Error("An interrupted save has an unknown outcome. Check Downloads before starting a new operation.");
  }
  const statuses = await getDownloadStatuses([...new Set(chunk.saves.map(save => save.downloadId))], true);
  const byId = new Map(statuses.map(item => [item.id, item.state]));
  if (chunk.saves.some(save => !["complete", "interrupted"].includes(byId.get(save.downloadId)))) {
    throw new Error("A file is still saving or its status is unavailable. Wait, then resume this batch.");
  }
  const queue = chunk.queue.map(entry => ({
    ...entry,
    status: entry.status === "complete" || chunk.saves.some(save => save.key === entry.key && byId.get(save.downloadId) === "complete")
      ? "complete" : entry.status === "skipped" ? "skipped" : "pending",
  }));
  const checkpoint = store.read(scope);
  if (checkpoint) {
    const completed = new Set(checkpoint.completed);
    const skipped = new Set(checkpoint.skipped || []);
    for (const id of new Set(queue.map(entry => entry.videoId))) {
      const entries = queue.filter(entry => entry.videoId === id);
      if (entries.every(entry => entry.status === "complete")) completed.add(id);
      else if (entries.every(entry => ["complete", "skipped"].includes(entry.status))) skipped.add(id);
    }
    checkpoint.completed = [...completed];
    checkpoint.skipped = [...skipped];
    store.save(checkpoint);
  }
  store.recordChunk({ context: { progressiveScope: scope }, queue }, []);
  await forgetInterruptedDownloads(queue);
  return queue;
}

export async function downloadAccountListBatches(source, { batchSize = 30, maxPosts, resume = false, skipDownloaded = false, onProgress } = {}) {
  if (activeAccountBatch || AppState.downloading.isDownloadingAll || downloadRecovery.runningFiles) {
    throw new Error("Finish or stop the current download before starting another list.");
  }
  if (["initiated", "ongoing", "downloading"].includes(AppState.scrapperDetails.scrappingStage)) {
    throw new Error("Stop the current automatic scrolling job before starting another list.");
  }
  const store = new ProgressiveBatch(sessionStorage);
  const controller = new AbortController();
  const job = { scope: source.scope, url: window.location.href, paused: false, stopped: false, abort: () => controller.abort() };
  activeAccountBatch = job;
  AppState.downloading.accountBatch = job;
  const previousTab = AppState.scrapperDetails.selectedTab;
  const previousCollection = AppState.scrapperDetails.selectedCollectionName;
  const previousSkip = AppState.scrapperDetails.skipDownloaded;
  // Auto-scroll leaves its own choice behind; this job filters duplicates itself.
  AppState.scrapperDetails.skipDownloaded = false;
  let duplicates = 0;
  AppState.scrapperDetails.selectedTab = source.kind;
  if (["collection", "playlist"].includes(source.kind)) AppState.scrapperDetails.selectedCollectionName = source.title || source.kind;
  let restored = null;
  let reviewCompleted = false;
  try {
    if (resume) restored = await reconcileProgressiveChunk(store, source.scope);
    const result = await store.run({
      scope: source.scope, batchSize, maxPosts, resume, signal: controller.signal,
      beforePage: async () => {
        while (job.paused && !job.stopped) await sleep(250);
        if (job.url !== window.location.href || !isExtensionEnabledSync()) controller.abort();
      },
      fetchPage: async (cursor, count, signal) => {
        if ((source.nativeMode || String(cursor).startsWith("native:")) && source.nativePage) {
          source.nativeMode = true;
          setNativeProgressiveList(source);
          return source.nativePage(cursor, count, signal);
        }
        try { return await fetchAccountListPage(source, cursor, count, signal); }
        catch (error) {
          if (!source.nativePage || signal.aborted) throw error;
          source.nativeMode = true;
          setNativeProgressiveList(source);
          console.warn("[Download] progressive-native-pagination", { kind: source.kind });
          return source.nativePage(cursor, count, signal);
        }
      },
      onProgress: status => {
        onProgress?.(status);
        if (status.phase === "load") {
          AppState.downloading.isDownloadingAll = true;
          AppState.downloading.pausedAll = job.paused;
          updateBatchDownloadProgress({ batchTotal: null, batchIndex: null, settled: 0, batchNumber: status.batches + 1, phase: job.paused ? "paused" : "load", progress: null, unit: "posts", imageIndex: null, imageTotal: null, savedPosts: status.saved });
        }
      },
      downloadBatch: async (items, checkpoint) => {
        while (job.paused && !job.stopped) await sleep(250);
        controller.signal.throwIfAborted();
        const omitted = [];
        const available = items.map((item, index) => {
          const media = buildVideoLinkMeta(item, index);
          const hasSource = media?.isImage
            ? media.imagePostImages?.length && media.imagePostImages.every(url => /^https?:\/\//i.test(url))
            : media?.videoSources?.some(candidate => !candidate.experimentalOnly && candidate.audioStatus === "muxed" && /^https?:\/\//i.test(candidate.url));
          if (!media || !hasSource) {
            omitted.push(String(item.id || item.videoId));
            return null;
          }
          return media;
        }).filter(Boolean);
        const downloaded = !skipDownloaded ? new Set() : await findDownloadedIds(getCurrentPageUsername(), available).catch(error => {
          console.warn("[Download] history-unavailable", error.message);
          return new Set();
        });
        duplicates += downloaded.size;
        omitted.push(...downloaded);
        const links = available.filter(media => !downloaded.has(String(media.videoId)));
        if (!links.length) return { completed: [], skipped: omitted };
        const mainBtn = document.getElementById(DOM_IDS.DOWNLOAD_ALL_BUTTON);
        return runRecoveryOperation(links, { kind: source.kind }, async () => {
          downloadRecovery.operation.refreshCount = checkpoint.refreshCount || 0;
          if (restored) {
            for (const entry of downloadRecovery.operation.queue) {
              const previous = restored.find(candidate => candidate.key === entry.key);
              if (previous && ["complete", "skipped"].includes(previous.status)) entry.status = previous.status;
            }
            restored = null;
          }
          const result = await downloadAllLinksAttempt(mainBtn, {
            links, batchType: source.kind,
            progressKey: `progressive:${source.scope}:${checkpoint.batches}`,
          });
          updateBatchDownloadProgress({ phase: "save", progress: null });
          const queue = await downloadRecovery.confirmSaves(ids => getDownloadStatuses(ids, true));
          await forgetInterruptedDownloads(queue);
          const completed = [];
          const skipped = [...omitted];
          for (const item of items) {
            const id = String(item.id || item.videoId);
            const files = queue.filter(entry => entry.videoId === id);
            if (files.length && files.every(entry => entry.status === "complete")) completed.push(id);
            else if (files.length && files.every(entry => ["complete", "skipped"].includes(entry.status))) skipped.push(id);
          }
          AppState.leaderboard.newlyConfirmedMedia = [];
          return { completed, skipped, stopped: !!result?.stopped || job.stopped };
        });
      },
    });
    reviewCompleted = !result.stopped && (result.finished || result.limitReached);
    return { ...result, duplicates };
  } finally {
    activeAccountBatch = null;
    setNativeProgressiveList(null);
    AppState.downloading.accountBatch = null;
    AppState.downloading.isActive = false;
    AppState.downloading.isDownloadingAll = false;
    AppState.downloading.pausedAll = false;
    AppState.downloading.batchProgress = null;
    AppState.scrapperDetails.selectedTab = previousTab;
    AppState.scrapperDetails.selectedCollectionName = previousCollection;
    AppState.scrapperDetails.skipDownloaded = previousSkip;
    updateDownloadButtonLabelSimple();
    if (reviewCompleted && !job.stopped && !controller.signal.aborted) scheduleReviewPopup();
  }
}

export function restoreDownloadRecovery() {
  const checkpoint = downloadRecovery.read(window.location.href);
  if (!checkpoint) return false;
  try {
    downloadRecovery.adopt(checkpoint);
  } catch (error) {
    console.warn("[Download] refresh-resume-storage-unavailable", { error: error.message });
    return false;
  }
  const resume = () => { void resumeDownloadCheckpoint(checkpoint); };
  if (checkpoint.phase === "ready" && !checkpoint.paused) {
    setTimeout(resume, 0);
    return true;
  }
  const content = document.createElement("div");
  const title = document.createElement("h3");
  bindText(title, "resumeSaved");
  const description = document.createElement("p");
  const remaining = checkpoint.queue.filter(entry => !["complete", "skipped"].includes(entry.status)).length;
  bindText(description, "recoveryQueue", { count: remaining });
  const resumeBtn = document.createElement("button");
  resumeBtn.className = "ettpd-modal-button primary";
  bindText(resumeBtn, "resume");
  const stopBtn = document.createElement("button");
  stopBtn.className = "ettpd-modal-button danger";
  bindText(stopBtn, "stop");
  content.append(title, description, resumeBtn, stopBtn);
  const modal = createModal({ children: [content], onClose: () => downloadRecovery.finish() });
  resumeBtn.onclick = () => { modal.remove(); checkpoint.paused = false; resume(); };
  stopBtn.onclick = () => { modal.remove(); downloadRecovery.finish(); };
  return true;
}

async function resumeDownloadCheckpoint(checkpoint) {
  let completed = 0;
  let processed = 0;
  let reviewCompleted = false;
  const recordedPosts = new Set();
  try {
    while (true) {
      try {
        downloadRecovery.operation.queue = await downloadRecovery.confirmSaves(getDownloadStatuses);
        break;
      } catch (error) {
        const retry = await showAlertModal(escapeHtml(t("recoveryCheckFailed")), t("retry"), () => {});
        if (!retry) return;
      }
    }
    downloadRecovery.persistPaused();
    Object.assign(AppState.downloadPreferences, checkpoint.context.preferences, { autoScrollMode: "off" });
    Object.assign(AppState.scrapperDetails, checkpoint.context.scrapperDetails, {
      isAutoBatchDownloading: false,
      scrappingStage: "completed",
      paused: false,
    });
    AppState.ui.isDownloaderClosed = false;
    displayFoundUrls({ forced: true });
    AppState.downloading.isDownloadingAll = true;
    AppState.downloading.batchType = ["playlist", "episodes", "collection"].includes(checkpoint.kind) ? checkpoint.kind : "all";
    AppState.downloading.pausedAll = !!checkpoint.paused;
    const remaining = downloadRecovery.operation.queue.filter(entry => !["complete", "skipped"].includes(entry.status)).length;
    updateBatchDownloadProgress({ batchTotal: remaining, batchIndex: 1, settled: 0, unit: checkpoint.kind === "episodes" ? "episodes" : "files", phase: "prepare", progress: null });
    const mainBtn = document.getElementById(DOM_IDS.DOWNLOAD_ALL_BUTTON);
    console.warn("[Download] refresh-resume-started", { operationId: checkpoint.id, refreshCount: 1 });
    for (const entry of downloadRecovery.operation.queue) {
      if (["complete", "skipped"].includes(entry.status)) continue;
      let resolved = false;
      let forceHydration = false;
      while (!resolved && AppState.downloading.isDownloadingAll) {
        updateBatchDownloadProgress({ batchIndex: processed + 1, settled: processed, phase: AppState.downloading.pausedAll ? "paused" : "prepare", progress: null });
        while (AppState.downloading.pausedAll && AppState.downloading.isDownloadingAll) await sleep(250);
        if (!AppState.downloading.isDownloadingAll || !isExtensionEnabledSync()) break;
        let media;
        try {
          const cached = forceHydration ? null : AppState.allItemsEverSeen[entry.videoId];
          const item = cached || await hydrateTikTokVideoDetail(entry.videoId, entry.authorId, {
            refresh: true,
            signal: AbortSignal.timeout(12000),
            episodeNumber: checkpoint.kind === "episodes" ? entry.index + 1 : undefined,
          });
          if (!AppState.downloading.isDownloadingAll) break;
          media = item && String(item.id) === entry.videoId ? buildVideoLinkMeta(item, entry.index) : null;
          const hasSource = entry.isImage
            ? /^https?:\/\//i.test(media?.imagePostImages?.[entry.imageIndex] || "")
            : media?.videoSources?.some(source => !source.experimentalOnly && source.audioStatus === "muxed" && /^https?:\/\//i.test(source.url));
          if (!media || media.isImage !== entry.isImage || !hasSource) {
            const error = new Error("TikTok has not provided a downloadable source. Complete any verification in TikTok, then retry, skip, or stop.");
            error.code = "ERR_RESUME_METADATA";
            throw error;
          }
          AppState.allItemsEverSeen[entry.videoId] = item;
          updateDownloadButtonLabel(mainBtn, `Resuming: ${completed} files saved`);
          const saved = await downloadSingleMedia(media, {
            imageIndex: entry.imageIndex || 0,
            experimentalHd: entry.experimentalHd,
            recoveryFilename: entry.filename,
            recoveryResume: true,
          });
          if (saved) {
            completed += 1;
            if (!recordedPosts.has(entry.videoId)) {
              recordedPosts.add(entry.videoId);
              AppState.leaderboard.newlyConfirmedMedia.push(media);
            }
          }
          resolved = true;
        } catch (error) {
          if (isStopBatchError(error)) {
            stopActiveBatchDownload();
            break;
          }
          if ([DOWNLOAD_ACTION_CODES.skipFile, DOWNLOAD_ACTION_CODES.manualSave].includes(error?.code)) {
            entry.status = "skipped";
            resolved = true;
          } else {
            AppState.downloading.pausedAll = true;
            const action = await showDownloadFailureModal({
              filename: entry.filename || `${entry.videoId}.${entry.isImage ? "jpg" : "mp4"}`,
              url: null,
              error,
              media: entry,
            });
            AppState.downloading.pausedAll = false;
            if (action === "retry-file") {
              forceHydration = true;
            } else if (action === "skip-file") {
              entry.status = "skipped";
              resolved = true;
            } else {
              stopActiveBatchDownload();
              break;
            }
          }
          downloadRecovery.persistPaused();
        }
      }
      if (!AppState.downloading.isDownloadingAll) break;
      processed += 1;
    }
    updateDownloadButtonLabel(mainBtn, AppState.downloading.isDownloadingAll
      ? `Recovery finished: ${completed} files saved` : "Recovery stopped");
    if (completed) updateAllTimeDownloadsAndLeaderBoard(AppState.displayedState.itemsHash);
    reviewCompleted = completed > 0 && AppState.downloading.isDownloadingAll;
  } catch (error) {
    console.warn("[Download] refresh-resume-paused", { operationId: checkpoint.id, error: error.message });
    await showAlertModal(escapeHtml(t("resumeFailed")), t("close"), () => {});
  } finally {
    AppState.downloading.isActive = false;
    AppState.downloading.isDownloadingAll = false;
    AppState.downloading.pausedAll = false;
    AppState.downloading.batchType = null;
    AppState.downloading.batchProgress = null;
    updateDownloadButtonLabelSimple();
    downloadRecovery.finish();
    displayFoundUrls({ forced: true });
    if (reviewCompleted) scheduleReviewPopup();
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

export function stopActiveBatchDownload() {
  AppState.ui.reviewStopCount = (AppState.ui.reviewStopCount || 0) + 1;
  if (rateDonatePopupTimer !== null) {
    clearTimeout(rateDonatePopupTimer);
    rateDonatePopupTimer = null;
  }
  if (activeAccountBatch) { activeAccountBatch.stopped = true; activeAccountBatch.abort(); }
  AppState.downloadPreferences.autoScrollMode = "off";
  AppState.downloading.isActive = false;
  AppState.downloading.isDownloadingAll = false;
  AppState.downloading.pausedAll = false;
  AppState.downloading.batchType = null;
  AppState.downloading.activeBatchUrls = [];
  AppState.downloading.batchProgress = null;

  if (
    AppState.scrapperDetails.isAutoBatchDownloading ||
    AppState.scrapperDetails.scrappingStage === "initiated" ||
    AppState.scrapperDetails.scrappingStage === "ongoing" ||
    AppState.scrapperDetails.scrappingStage === "downloading"
  ) {
    AppState.scrapperDetails.isAutoBatchDownloading = false;
    AppState.scrapperDetails.scrappingStage = "completed";
    AppState.scrapperDetails.selectedTab = null;
    AppState.scrapperDetails.selectedCollectionName = null;
    AppState.scrapperDetails.originalPath = null;
    AppState.scrapperDetails.originalUsername = null;
    AppState.scrapperDetails.originalCollectionName = null;
    AppState.scrapperDetails.paused = false;
    AppState.scrapperDetails.currentBatch = 0;
    AppState.scrapperDetails.downloadedInBatches = 0;
    localStorage.setItem(
      STORAGE_KEYS.SCRAPPER_DETAILS,
      JSON.stringify(AppState.scrapperDetails),
    );
  }

  try {
    updateDownloadButtonLabelSimple();
    displayFoundUrls({ forced: true });
  } catch {}
}

export async function downloadAllPostImagesHandler(e, media) {
  return runRecoveryOperation([media], { kind: "images" }, () => downloadAllPostImagesAttempt(e, media));
}

async function downloadAllPostImagesAttempt(e, media) {
  if (e) e.stopPropagation();

  const downloadAllBtn = e?.currentTarget;
  let originalContent;
  let successfulDownloads = 0;
  let stopRequested = false;

  if (downloadAllBtn) {
    originalContent = downloadAllBtn.cloneNode(true);
    downloadAllBtn.textContent = "";
    const downloadingIcon5 = createIcon("hourglass", 16);
    downloadingIcon5.style.marginRight = "4px";
    downloadAllBtn.appendChild(downloadingIcon5);
    downloadAllBtn.appendChild(document.createTextNode(t("fetch")));
    downloadAllBtn.disabled = true;

    AppState.downloading.isActive = true;
    AppState.downloading.isDownloadingAll = true;
    updateBatchDownloadProgress({ batchTotal: media.imagePostImages.length, batchIndex: 1, settled: 0, unit: "photos", phase: "prepare", progress: null });
  }

  try {
    for (let i = 0; i < media.imagePostImages.length; i++) {
      if (downloadAllBtn) updateBatchDownloadProgress({ batchIndex: i + 1, settled: i, phase: "prepare", progress: null });
      console.log(
        "DEBUG_DL_ALLA Inside loop images dl ",
        i,
        media.imagePostImages.length,
      );
      try {
        if (downloadAllBtn) {
          downloadAllBtn.textContent = "";
          const downloadingIcon6 = createIcon("hourglass", 16);
          downloadingIcon6.style.marginRight = "4px";
          downloadAllBtn.appendChild(downloadingIcon6);
          downloadAllBtn.appendChild(
            document.createTextNode(
              t("progress", { current: i, total: media.imagePostImages.length }),
            ),
          );
        }

        const didDownload = await downloadSingleMedia(media, {
          imageIndex: i,
        });
        if (didDownload) successfulDownloads += 1;
      } catch (err) {
        if (isStopBatchError(err)) {
          stopRequested = true;
          break;
        }

        console.error(`Download failed for image ${i}`, err);
        if (downloadAllBtn) {
          downloadAllBtn.textContent = "";
          const failedIcon5 = createIcon("error", 16);
          failedIcon5.style.marginRight = "4px";
          downloadAllBtn.appendChild(failedIcon5);
          downloadAllBtn.appendChild(
            document.createTextNode(
              t("saveFailed"),
            ),
          );
        }
        await sleep(2000);
      }
    }

    if (successfulDownloads && !AppState.downloading.isDownloadingAll) {
      showCelebration(
        "downloads",
        getRandomDownloadSuccessMessage("photo", successfulDownloads),
        successfulDownloads,
      );
    }
  } catch (error) {
    console.warn("Unexpected error during bulk download:", error);
    if (isStopBatchError(error)) stopRequested = true;
  } finally {
    if (downloadAllBtn) {
      AppState.downloading.isActive = false;
      AppState.downloading.isDownloadingAll = false;
      AppState.downloading.batchProgress = null;
      updateDownloadButtonLabelSimple();
      downloadAllBtn.textContent = "";
      const statusIcon = createIcon(stopRequested ? "pause" : "check", 16);
      statusIcon.style.marginRight = "4px";
      downloadAllBtn.appendChild(statusIcon);
      downloadAllBtn.appendChild(
        document.createTextNode(stopRequested ? "Stopped" : "All Done!"),
      );
      setTimeout(() => {
        if (downloadAllBtn && originalContent) {
          downloadAllBtn.textContent =
            originalContent.textContent || originalContent.innerText || "";
          downloadAllBtn.disabled = false;
        }
        displayFoundUrls({ forced: true });
      }, 3000);
    }
  }

  if (!downloadAllBtn && stopRequested) {
    throw createDownloadActionError(
      DOWNLOAD_ACTION_CODES.stopBatch,
      "Batch stopped after failed image download.",
    );
  }

  return successfulDownloads;
}

async function fetchBlobWithProgress(url, onProgress, { signal } = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  let timeout;
  const resetTimeout = () => {
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      const error = new Error("HD source stopped responding for 30 seconds");
      error.code = "ERR_EXPERIMENTAL_HD_TIMEOUT";
      controller.abort(error);
    }, 30000);
  };
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener("abort", abort, { once: true });
  resetTimeout();
  try {
    const response = await fetch(url, { credentials: "include", signal: controller.signal });
    if (!response.ok) return { response, blob: null };
    resetTimeout();

    const total = Number(response.headers.get("content-length")) || 0;
    if (!response.body) {
      const blob = await response.blob();
      onProgress?.(blob.size, total || blob.size);
      return { response, blob };
    }

    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      resetTimeout();
      onProgress?.(loaded, total);
    }

    return {
      response,
      blob: new Blob(chunks, {
        type: response.headers.get("content-type") || "video/mp4",
      }),
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

async function downloadExperimentalHdSource(source, filename, onProgress) {
  if (!source?.url || !source?.audioUrl) {
    const error = new Error("Experimental HD audio pair is unavailable");
    error.code = "ERR_EXPERIMENTAL_HD_PAIR";
    throw error;
  }

  let videoLoaded = 0;
  let videoTotal = 0;
  let audioLoaded = 0;
  let audioTotal = 0;
  const reportFetchProgress = () => {
    const total = videoTotal > 0 && audioTotal > 0 ? videoTotal + audioTotal : 0;
    const loaded = videoLoaded + audioLoaded;
    onProgress?.({
      phase: "fetch",
      progress: total ? Math.min(1, loaded / total) : null,
      loaded,
      total,
    });
  };
  const controller = new AbortController();
  const fetchTrack = async (url, progress) => {
    const result = await fetchBlobWithProgress(url, progress, { signal: controller.signal });
    if (!result.response.ok || !result.blob) {
      const error = new Error(`Experimental HD fetch failed (${result.response.status})`);
      error.code = "ERR_EXPERIMENTAL_HD_FETCH";
      throw error;
    }
    return result;
  };
  const [videoResult, audioResult] = await Promise.all([
    fetchTrack(source.url, (loaded, total) => {
      videoLoaded = loaded;
      videoTotal = total;
      reportFetchProgress();
    }),
    fetchTrack(source.audioUrl, (loaded, total) => {
      audioLoaded = loaded;
      audioTotal = total;
      reportFetchProgress();
    }),
  ]).catch(error => { controller.abort(error); throw error; });
  const videoResponse = videoResult.response;
  const audioResponse = audioResult.response;
  if (!videoResponse.ok || !audioResponse.ok) {
    const error = new Error(
      `Experimental HD fetch failed (${videoResponse.status}/${audioResponse.status})`,
    );
    error.code = "ERR_EXPERIMENTAL_HD_FETCH";
    throw error;
  }

  onProgress?.({ phase: "fetch", progress: 1, loaded: videoResult.blob.size + audioResult.blob.size, total: videoResult.blob.size + audioResult.blob.size });
  onProgress?.({ phase: "mux", progress: 0 });
  const muxedBlob = await remuxAdaptiveVideoAndAudio(
    videoResult.blob,
    audioResult.blob,
    onProgress,
  );
  const muxedUrl = URL.createObjectURL(muxedBlob);

  try {
    onProgress?.({ phase: "save", progress: 0 });
    await downloadURLToDisk(muxedUrl, filename, {
      allowFailureModal: false,
      maxRetries: 1,
    });
    onProgress?.({ phase: "save", progress: 1 });
  } finally {
    URL.revokeObjectURL(muxedUrl);
  }
}

async function downloadExperimentalGatewaySource(source, filename, onProgress) {
  let loadedBytes = 0;
  let totalBytes = 0;
  const result = await fetchBlobWithProgress(source.url, (loaded, total) => {
    loadedBytes = loaded;
    totalBytes = total;
    onProgress?.({
      phase: "fetch",
      progress: total ? Math.min(1, loaded / total) : null,
      loaded,
      total,
    });
  });
  if (!result.response.ok || !result.blob) {
    const error = new Error(
      `Experimental HD gateway fetch failed (${result.response.status})`,
    );
    error.code = "ERR_EXPERIMENTAL_HD_GATEWAY";
    throw error;
  }

  if (!totalBytes) {
    onProgress?.({
      phase: "fetch",
      progress: 1,
      loaded: loadedBytes || result.blob.size,
      total: loadedBytes || result.blob.size,
    });
  }
  const input = new Input({
    formats: [new Mp4InputFormat()],
    source: new BlobSource(result.blob),
  });
  let videoOnly = false;
  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTrack = await input.getPrimaryAudioTrack();
    if (!videoTrack || (!audioTrack && !source.audioUrl)) {
      const error = new Error(
        "Experimental HD gateway did not return complete audio and video",
      );
      error.code = "ERR_EXPERIMENTAL_HD_INCOMPLETE";
      throw error;
    }

    const [width, height, videoDuration, audioDuration] = await Promise.all([
      videoTrack.getDisplayWidth(),
      videoTrack.getDisplayHeight(),
      videoTrack.computeDuration(),
      audioTrack ? audioTrack.computeDuration() : null,
    ]);
    const actualShortEdge = Math.min(width, height);
    const expectedShortEdge = Math.max(1080, Math.min(
      Number(source.width) || 0,
      Number(source.height) || 0,
    ));
    const durationTolerance = Math.max(1, videoDuration * 0.01);
    if (
      (expectedShortEdge && actualShortEdge < expectedShortEdge) ||
      (audioTrack && Math.abs(videoDuration - audioDuration) > durationTolerance)
    ) {
      const error = new Error(
        "Experimental HD gateway media did not match its advertised rendition",
      );
      error.code = "ERR_EXPERIMENTAL_HD_MISMATCH";
      throw error;
    }
    source.probedWidth = width;
    source.probedHeight = height;
    source.probedVideoDuration = videoDuration;
    source.probedAudioDuration = audioDuration;
    videoOnly = !audioTrack;
  } finally {
    input.dispose();
  }
  let outputBlob = result.blob;
  if (videoOnly) {
    // The gateway often redirects HD to a video-only DASH stream; pair it with the post's listed audio.
    onProgress?.({ phase: "fetch", progress: null });
    const audioResult = await fetchBlobWithProgress(source.audioUrl, null);
    if (!audioResult.response.ok || !audioResult.blob) {
      const error = new Error(`Experimental HD audio fetch failed (${audioResult.response.status})`);
      error.code = "ERR_EXPERIMENTAL_HD_FETCH";
      throw error;
    }
    onProgress?.({ phase: "mux", progress: 0 });
    outputBlob = await remuxAdaptiveVideoAndAudio(result.blob, audioResult.blob, onProgress);
  }
  const blobUrl = URL.createObjectURL(outputBlob);
  try {
    onProgress?.({ phase: "save", progress: 0 });
    await downloadURLToDisk(blobUrl, filename, {
      allowFailureModal: false,
      maxRetries: 1,
    });
    onProgress?.({ phase: "save", progress: 1 });
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

const fallbackVideoHydrations = new Map();

async function recoverFailedVideoDownload(media, failedSource, attemptedUrls, filename, onProgress, error) {
  if (media.isImage || !["ERR_BLOB_FETCH", "ERR_FETCH", "ERR_HTTP", "ERR_EMPTY_BLOB"].includes(error?.code)) {
    return false;
  }
  const videoId = String(media.videoId || media.id || "");
  if (!/^\d+$/.test(videoId)) return false;
  const triedUrls = new Set(attemptedUrls);
  const trySources = async (recovered, item, recoveryStage) => {
    const candidates = (recovered?.videoSources || []).filter((source) =>
      /^https?:\/\//i.test(source.url || "") &&
      !source.experimentalOnly && source.audioStatus === "muxed" &&
      !triedUrls.has(source.url),
    ).slice(0, 3);
    for (const source of candidates) {
      triedUrls.add(source.url);
      try {
        await downloadURLToDisk(source.url, filename, {
          allowFailureModal: false,
          maxRetries: 1,
          onProgress,
        });
      } catch (recoveryError) {
        console.warn("[Download] fallback-fix-source-failed", {
          videoId,
          recoveryStage,
          code: recoveryError?.code || null,
        });
        continue;
      }
      if (item) AppState.allItemsEverSeen[videoId] = item;
      Object.assign(failedSource, source);
      console.warn("[Download] fallback-fix-applied", {
        videoId,
        recoveryStage,
        originalCode: error.code,
        quality: source.qualityLabel,
      });
      return true;
    }
    return false;
  };
  const cachedItem = AppState.allItemsEverSeen[videoId];
  const cachedMedia = AppState.allDirectLinks.find(
    (candidate) => String(candidate.videoId) === videoId,
  );
  if (await trySources(cachedMedia, null, "cached")) return true;
  if (cachedItem && await trySources(buildVideoLinkMeta(cachedItem, media.index), cachedItem, "cached")) return true;
  const authorId = /^[\w.]+$/.test(media.authorId || "") ? media.authorId : "";
  let hydration = fallbackVideoHydrations.get(videoId);
  if (!hydration) {
    hydration = hydrateTikTokVideoDetail(videoId, authorId, {
      refresh: true,
      signal: AbortSignal.timeout(12000),
      episodeNumber: media.episodeNumber,
    }).finally(() => fallbackVideoHydrations.delete(videoId));
    fallbackVideoHydrations.set(videoId, hydration);
  }
  const item = await hydration;
  if (String(item?.id || "") !== videoId) {
    console.warn("[Download] fallback-fix-metadata-unavailable", { videoId });
    return false;
  }
  const recovered = buildVideoLinkMeta(item, media.index);
  if (await trySources(recovered, item, "hydrated")) return true;
  console.warn("[Download] fallback-fix-unavailable", { videoId });
  return false;
}

export async function downloadSingleMedia(media, options = {}) {
  if (activeAccountBatch && activeAccountBatch.url !== window.location.href) {
    stopActiveBatchDownload();
    throw createDownloadActionError(DOWNLOAD_ACTION_CODES.stopBatch, "Account page changed; batch stopped.");
  }
  return runRecoveryOperation([media], {
    single: true,
    imageIndex: options.imageIndex,
    experimentalHd: !!options.experimentalHd,
  }, () => downloadRecovery.file(media, options, () => {
    const progressContext = {
      imageIndex: media.isImage ? options.imageIndex || 0 : null,
      imageTotal: media.isImage ? media.imagePostImages?.length || 1 : null,
    };
    if (AppState.downloading.isDownloadingAll) {
      updateBatchDownloadProgress({ ...progressContext, phase: "prepare", progress: null, loaded: null, total: null });
    }
    return downloadSingleMediaAttempt(media, {
      ...options,
      onProgress: (status) => {
        options.onProgress?.(status);
        if (AppState.downloading.isDownloadingAll) updateBatchDownloadProgress({ ...progressContext, ...status });
      },
    });
  }));
}

async function downloadSingleMediaAttempt(
  media,
  {
    imageIndex = 0,
    experimentalHd = false,
    onProgress = null,
    recoveryFilename = null,
    recoveryResume = false,
  } = { imageIndex: 0 },
) {
  console.log("DEBUG_DL_ALLA ondownload received ", {
    imageIndex,
  });

  // Check if we should skip this download (if skipDownloaded is enabled)
  // This ensures we don't download videos that already exist, even when called directly
  const shouldSkipDownloaded = AppState.scrapperDetails.skipDownloaded && !recoveryResume;
  if (shouldSkipDownloaded) {
    try {
      const videoId = media.id || media.videoId;
      if (videoId) {
        const username = getCurrentPageUsername();
        // Use the stored selectedTab from scrapperDetails, or fall back to detectCurrentTabName
        let tabName =
          AppState.scrapperDetails.selectedTab || detectCurrentTabName();

        // Handle collection tab name
        if (
          tabName === "collection" &&
          AppState.scrapperDetails.selectedCollectionName
        ) {
          tabName = AppState.scrapperDetails.selectedCollectionName;
        }

        if (username && username !== "😃" && tabName) {
          // For images, check the specific image index
          if (media.isImage && media.imagePostImages?.length > 0) {
            const exists = await hasVideoId(
              username,
              tabName,
              videoId,
              imageIndex,
            );
            if (exists) {
              console.log(
                "[Download] Skipping download - video already exists:",
                {
                  videoId,
                  username,
                  tabName,
                  imageIndex,
                },
              );
              return false; // Skip download
            }
          } else {
            // For videos, check with null imageIndex
            const exists = await hasVideoId(username, tabName, videoId, null);
            if (exists) {
              console.log(
                "[Download] Skipping download - video already exists:",
                {
                  videoId,
                  username,
                  tabName,
                },
              );
              return false; // Skip download
            }
          }
        }
      }
    } catch (checkErr) {
      console.warn(
        "[Download] Failed to check if video should be skipped:",
        checkErr,
      );
      // Continue with download if check fails (fail open)
    }
  }

  let filename = recoveryFilename || getDownloadFilePath(media, {
    imageIndex,
    options: { quality: media.qualityLabel },
  });
  try {
    const imageUrl = media.isImage
      ? media.imagePostImages?.[imageIndex]
      : null;
    const allVideoSources = media.isImage
      ? []
      : [
          ...(Array.isArray(media.videoSources) ? media.videoSources : []),
          {
            url: media.url,
            qualityLabel: media.qualityLabel || "?",
            qualityTier: media.qualityTier || "unknown",
          },
        ];
    const preferredHd = experimentalHd ? getPreferredExperimentalHdSource(media) : null;
    const standardSources = allVideoSources.filter(source => !source.experimentalOnly);
    const videoSources = preferredHd ? [preferredHd, ...standardSources] : standardSources;
    const seenUrls = new Set();
    const sources = (media.isImage ? [{ url: imageUrl }] : videoSources).filter(
      (source) => {
        if (!source?.url || seenUrls.has(source.url)) return false;
        seenUrls.add(source.url);
        return true;
      },
    );

    if (!sources.length) {
      const missingSourceError = new Error("No downloadable media source found");
      missingSourceError.code = "ERR_MISSING_SOURCE";
      throw missingSourceError;
    }

    for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
      const source = sources[sourceIndex];
      const isLastSource = sourceIndex === sources.length - 1;
      filename = recoveryFilename || getDownloadFilePath(media, {
        imageIndex,
        options: {
          quality: media.isImage ? "SD" : source.qualityLabel,
          qualityTier: source.qualityTier,
        },
      });

      const reportProgress = status => onProgress?.({
        ...status,
        experimentalHd: !!preferredHd,
        quality: source.experimentalOnly ? "hd" : "standard",
      });
      try {
        reportProgress({ phase: "prepare", progress: null });
        if (experimentalHd && source.experimentalOnly) {
          if (source.deliveryMethod === "tiktok-gateway-muxed") {
            await downloadExperimentalGatewaySource(
              source,
              filename,
              reportProgress,
            );
          } else if (source.audioStatus === "separate" && source.audioUrl) {
            await downloadExperimentalHdSource(source, filename, reportProgress);
          } else {
            throw new Error("Experimental HD source is incomplete");
          }
        } else {
          await downloadURLToDisk(source.url, filename, {
            media,
            allowFailureModal: isLastSource,
            maxRetries: isLastSource ? 3 : 2,
            onProgress: reportProgress,
            recoverAfterFailure: !media.isImage && isLastSource
              ? (error) => recoverFailedVideoDownload(
                  media, source, seenUrls, filename, reportProgress, error,
                )
              : null,
          });
        }

        if (!media.isImage && !source.experimentalOnly) {
          media.url = source.url;
          media.qualityLabel = source.qualityLabel || "?";
          media.qualityTier = source.qualityTier || "unknown";
          media.resolutionLabel = source.resolutionLabel || null;
          media.videoBitrate = source.bitrate || media.videoBitrate;
          media.definition = source.definition || media.definition;
          media.videoWidth = source.width || media.videoWidth;
          media.videoHeight = source.height || media.videoHeight;
        }
        break;
      } catch (sourceError) {
        if (isStopBatchError(sourceError)) throw sourceError;
        if (isLastSource) throw sourceError;
        if (source.experimentalOnly) {
          onProgress?.({ phase: "fallback", progress: null, experimentalHd: true, quality: "standard", reason: sourceError.code || "ERR_EXPERIMENTAL_HD" });
          console.warn("[Download] experimental-hd-fallback", {
            videoId: media.videoId || media.id,
            method: source.deliveryMethod,
            code: sourceError.code || "ERR_EXPERIMENTAL_HD",
            message: sourceError.message,
            hdAttempts: 1,
          });
        }
        console.warn("[Download] Trying lower-quality fallback source", {
          mediaId: media?.id || media?.videoId || null,
          failedQuality: source.qualityLabel || "?",
          nextQuality: sources[sourceIndex + 1]?.qualityLabel || "?",
          code: sourceError?.code || null,
        });
      }
    }

    // Track download progress
    try {
      const videoId = media.id || media.videoId;
      console.log(
        "[Download Tracking] downloadSingleMedia - tracking download:",
        {
          videoId,
          mediaId: media.id,
          mediaVideoId: media.videoId,
          isImage: media.isImage,
          imageIndex,
          mediaKeys: Object.keys(media),
        },
      );

      if (videoId) {
        const username = getCurrentPageUsername();
        const tabName = detectCurrentTabName();
        console.log("[Download Tracking] Extracted context:", {
          username,
          tabName,
          videoId,
        });

        if (username && username !== "😃" && tabName) {
          console.log("[Download Tracking] Calling appendVideoId with:", {
            username,
            tabName,
            videoId,
            imageIndex: media.isImage ? imageIndex : null,
          });
          await appendVideoId(
            username,
            tabName,
            videoId,
            media.isImage ? imageIndex : null,
          );
        } else {
          console.warn(
            "[Download Tracking] Skipping tracking - invalid context:",
            {
              username,
              tabName,
              usernameValid: username && username !== "😃",
              tabNameValid: !!tabName,
            },
          );
        }
      } else {
        console.warn("[Download Tracking] No videoId found in media object");
      }
    } catch (trackErr) {
      console.warn("[Progress Tracking] Failed to track download:", trackErr);
    }

    if (!AppState.downloading.isDownloadingAll) {
      showCelebration(
        "downloads",
        getRandomDownloadSuccessMessage(media.isImage ? "photo" : "video", 1),
      );
    }

    return true;
  } catch (err) {
    console.error("[Download] downloadSingleMedia failed", {
      filename,
      mediaId: media?.id || media?.videoId || null,
      isImage: !!media?.isImage,
      imageIndex,
      code: err?.code || null,
      error: err?.message || String(err),
    });
    AppState.debug.active ? console.warn(err) : null;
    console.log("DEBUG_DL_ALLA ondownload errored ", {
      imageIndex,
      media,
      err,
    });
    throw err;
  }
}

async function prepareBatchMediaForDownload(media) {
  if (
    !AppState.downloadPreferences.experimentalHd ||
    media?.isImage ||
    !media?.videoId
  ) {
    return media;
  }

  const standardIsHd = media.qualityTier === "hd";
  const hasExperimentalHdSource = (media.videoSources || []).some(
    (source) =>
      source.experimentalOnly &&
      source.qualityTier === "hd" &&
      source.audioStatus !== "video-only",
  );
  if (standardIsHd || hasExperimentalHdSource) return media;

  const hydratedItem = await hydrateTikTokVideoDetail(
    media.videoId,
    media.authorId,
  );
  if (!hydratedItem) return media;

  return buildVideoLinkMeta(hydratedItem, media.index) || media;
}

// Batch download function for scrapper
export async function downloadBatch(items, batchNumber) {
  return runRecoveryOperation(items, { kind: "scrapper" }, () => downloadBatchAttempt(items, batchNumber));
}

async function downloadBatchAttempt(items, batchNumber) {
  if (AppState.debug.active)
    console.log(
      `[Batch ${batchNumber}] Starting batch download of ${items.length} items`,
    );

  AppState.downloading.isActive = true;
  AppState.downloading.isDownloadingAll = true;
  AppState.scrapperDetails.currentBatch = batchNumber;
  updateBatchDownloadProgress({ batchTotal: items.length, batchIndex: 1, settled: 0, unit: "posts", phase: "prepare", progress: null });

  let newVideoDownloadedCount = 0;
  let hasImage = false;
  let stoppedByUser = false;

  try {
    for (let i = 0; i < items.length; i++) {
      updateBatchDownloadProgress({ batchIndex: i + 1, settled: i, phase: AppState.scrapperDetails.paused ? "paused" : "prepare", progress: null });
      if (!AppState.downloading.isDownloadingAll) {
        stoppedByUser = true;
        break;
      }

      // Respect pause state
      while (AppState.scrapperDetails.paused) await sleep(800);

      if (!AppState.downloading.isDownloadingAll) {
        stoppedByUser = true;
        break;
      }

      const media = await prepareBatchMediaForDownload(items[i]);

      // Skip if saved in this session
      if (AppState.downloadedURLs.includes(media.url)) {
        downloadRecovery.skip(media);
        console.log(
          `[Batch ${batchNumber}] Item ${i + 1} saved (session):`,
          media.videoId,
        );
        continue;
      }

      // Note: Skip check for already-downloaded items is now handled in downloadSingleMedia
      // before calling downloadURLToDisk, so we don't need to check here

      try {
        updateDownloadButtonLabelSimple();
        const result = await (!media.isImage
          ? downloadSingleMedia(media, {
              experimentalHd:
                AppState.downloadPreferences.experimentalHd,
            })
          : downloadAllPostImagesHandler(null, media));

        const didDownload = media.isImage ? result > 0 : result !== false;
        if (!didDownload) continue;

        AppState.downloadedURLs.push(media.url);

        // Load confirmed downloaded urls
        AppState.leaderboard.newlyConfirmedMedia.push(media);

        if (media.isImage) hasImage = true;
        newVideoDownloadedCount += 1;

        // Update batch progress
        AppState.scrapperDetails.downloadedInBatches += 1;
        localStorage.setItem(
          STORAGE_KEYS.SCRAPPER_DETAILS,
          JSON.stringify(AppState.scrapperDetails),
        );
      } catch (err) {
        if (isStopBatchError(err)) {
          stoppedByUser = true;
          break;
        }

        console.log(
          `[Batch ${batchNumber}] Failed to download item ${i + 1}:`,
          err,
        );
        if (AppState.debug.active) console.warn(err);
      }
    }

    if (AppState.debug.active)
      console.log(
        `[Batch ${batchNumber}] Completed: ${newVideoDownloadedCount} new items downloaded`,
      );

    return {
      success: !stoppedByUser,
      downloaded: newVideoDownloadedCount,
      hasImage,
      stopped: stoppedByUser,
    };
  } catch (error) {
    console.error(`[Batch ${batchNumber}] Error:`, error);
    return {
      success: false,
      downloaded: newVideoDownloadedCount,
      hasImage,
      error,
      stopped: stoppedByUser,
    };
  } finally {
    AppState.downloading.isActive = false;
    AppState.downloading.isDownloadingAll = false;
    AppState.downloading.batchProgress = null;
    updateDownloadButtonLabelSimple();
  }
}

// export function downloadURLToDisk(url, filename, options = {}) {
//   return new Promise((resolve, reject) => {
//     const maxRetries = 3;
//     let attempt = options.retryCount || 1;

//     function attemptDownload(omitCookies) {
//       AppState.downloading.isActive = true;
//       displayFoundUrls({ forced: true });

//       fetch(url, { credentials: omitCookies ? "omit" : "include" })
//         .then((resp) => {
//           AppState.downloading.isActive = false;
//           displayFoundUrls({ forced: true });

//           if (!resp.ok) throw new Error(resp.statusText);
//           return resp.blob();
//         })
//         .then((blob) => {
//           if (blob.size === 0) throw new Error("Empty file");

//           const blobUrl = URL.createObjectURL(blob);

//           function handleResponse(event) {
//             if (
//               event.source !== window ||
//               !event.data ||
//               event.data.type !== "BLOB_DOWNLOAD_RESPONSE"
//             )
//               return;

//             window.removeEventListener("message", handleResponse);

//             try {
//               URL.revokeObjectURL(blobUrl);
//             } catch (e) {
//               if (AppState.debug.active)
//                 console.warn("⚠️ Failed to revoke blob URL:", e);
//             }

//             if (event.data.success) {
//               resolve(true);
//               AppState.sessionHasConfirmedDownloads = true;
//             } else {
//               reject(new Error(event.data.error || "Unknown download error"));
//             }
//           }

//           window.addEventListener("message", handleResponse);

//           sendBasicBlobDownloadRequest({
//             blobUrl,
//             filename,
//             showFolderPicker: AppState.downloadPreferences.showFolderPicker,
//           });
//         })
//         .catch(async (err) => {
//           AppState.downloading.isActive = false;
//           displayFoundUrls({ forced: true });

//           if (AppState.debug.active)
//             console.warn(`❌ Download error [attempt ${attempt}]:`, err);

//           if (attempt < maxRetries) {
//             attempt++;
//             const nextOmit = attempt === 2;
//             if (AppState.debug.active)
//               console.warn("⚠️ Retrying download attempt", attempt);
//             attemptDownload(nextOmit);
//           } else {
//             if (AppState.debug.active)
//               console.warn("⚠️ All attempts failed. Falling back...");

//             if (AppState.downloadPreferences.skipFailedDownloads) {
//               if (AppState.debug.active)
//                 console.warn(
//                   "⚠️ All attempts failed. Skipped as failed download."
//                 );
//               return reject(err);
//             }
//             await showAlertModal(
//               `⚠️ <b>Something went wrong.</b><br><br>
//   We'll try saving the video to your device's Downloads folder, or opening it in a new tab.<br><br>
//   If it opens in a new tab, please right-click and choose “Save As” to download it manually.<br><br>
//   This issue often happens if the post's privacy is set to <b>Only Me</b> or similar — in those cases, the downloader can't access it directly, but “Save As” in your browser may still work.<br><br>
//   <b>File:</b> ${filename.split("/").pop() || "Unknown"}`
//             );

//             const a = document.createElement("a");
//             a.href = url;
//             a.download = filename;
//             a.target = "_blank";
//             document.body?.appendChild(a);
//             a.click();
//             document.body?.removeChild(a);

//             // Do NOT resolve or reject — just let the user handle it manually
//             reject(true);
//           }
//         });
//     }

//     attemptDownload(options.omitCookies || false);
//   });
// }

// page script
function uuid() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function postBlobDownloadRequest({ id, blobUrl, filename, showFolderPicker }) {
  // Validate filename before sending
  if (!filename || typeof filename !== "string" || !filename.trim()) {
    const err = new Error(
      `Invalid filename provided to postBlobDownloadRequest: ${typeof filename} - "${filename}"`,
    );
    err.code = "ERR_INVALID_FILENAME";
    console.error("[Download] ❌ Invalid filename:", {
      filename,
      type: typeof filename,
      trimmed: filename?.trim(),
      error: err.message,
    });
    throw err;
  }

  const sanitizedFilename = sanitizeDownloadFilename(
    filename.replace(/[{}]/g, ""),
  );

  if (AppState?.debug?.active) {
    console.warn("[Download] Posting blob download request", {
      requestId: id,
      filename,
      filenameLength: filename?.length ?? null,
      hasUnicode: /[^\x00-\x7F]/.test(filename || ""),
      sanitizedFilenameChanged: sanitizedFilename !== filename,
      showFolderPicker: !!showFolderPicker,
      blobUrlPrefix:
        typeof blobUrl === "string" ? blobUrl.slice(0, 32) : typeof blobUrl,
    });
  }

  window.postMessage(
    {
      type: "BLOB_DOWNLOAD_REQUEST",
      id,
      payload: {
        blobUrl,
        filename: sanitizedFilename,
        requestId: id,
        showFolderPicker: !!showFolderPicker,
      },
    },
    "*",
  );
}

function waitForBlobDownloadResponse(id, timeoutMs = 25000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      window.removeEventListener("message", onMsg);
      clearTimeout(timer);
      resolve(val);
    };

    function onMsg(ev) {
      const d = ev?.data;
      if (
        ev.source !== window ||
        !d ||
        d.type !== "BLOB_DOWNLOAD_RESPONSE" ||
        d.id !== id
      )
        return;

      if (d?.success !== true) {
        console.error("[Download] Content script reported a failed save", {
          requestId: id,
          code: d?.code || null,
          error: d?.error || null,
          downloadId: d?.downloadId ?? null,
        });
      }

      finish(d);
    }

    const timer = setTimeout(() => {
      console.error(
        "[Download] Timed out waiting for content-script response",
        {
          requestId: id,
          timeoutMs,
        },
      );
      finish({
        success: false,
        code: "ERR_PAGE_TIMEOUT",
        error: "No content-script response within 25s",
      });
    }, timeoutMs);

    window.addEventListener("message", onMsg);
  });
}
window.__dl = downloadURLToDisk;
export async function downloadURLToDisk(url, filename, options = {}) {
  downloadRecovery.filename(filename);
  const maxRetries = Math.max(1, Number(options.maxRetries) || 3);
  let attempt = options.retryCount || 1;
  let activeUrl = url;
  const getFreshUrl =
    typeof options.getFreshUrl === "function" ? options.getFreshUrl : null;

  const setActive = (val) => {
    try {
      AppState.downloading.isActive = !!val;
      displayFoundUrls({ forced: true });
    } catch {}
  };

  while (attempt <= maxRetries) {
    const requestId = uuid();
    const currentUrl = activeUrl;
    const omitCookies = options.omitCookies ?? attempt === 2; // 2nd try: omit cookies
    const browserType = detectBrowserType();
    const useNativeDownload = AppState?.downloadPreferences?.useNativeDownload;
    const shouldUseNative =
      useNativeDownload === true ||
      (useNativeDownload === null && browserType === "brave");
    const showFolderPicker = shouldUseNative
      ? false
      : AppState?.downloadPreferences?.showFolderPicker;

    if (AppState?.debug?.active) {
      console.warn("[Download] Starting automatic save attempt", {
        requestId,
        attempt,
        maxRetries,
        filename,
        omitCookies,
        browserType,
        useNativeDownloadPreference: useNativeDownload,
        showFolderPicker,
        url:
          typeof currentUrl === "string"
            ? currentUrl.slice(0, 160)
            : typeof currentUrl,
      });
    }

    try {
      setActive(true);
      options.onProgress?.({ phase: attempt > 1 ? "retry" : "fetch", progress: null, attempt, maxRetries });
      let resp;
      try {
        resp = await fetch(currentUrl, {
          credentials: omitCookies ? "omit" : "include",
        });
      } catch (fetchError) {
        console.error("[Download] Source fetch threw before browser save", {
          requestId,
          attempt,
          filename,
          omitCookies,
          isBlobUrl:
            typeof currentUrl === "string" && /^blob:/i.test(currentUrl),
          url:
            typeof currentUrl === "string"
              ? currentUrl.slice(0, 160)
              : typeof currentUrl,
          error: fetchError?.message || String(fetchError),
        });
        const err = new Error(fetchError?.message || String(fetchError));
        err.code =
          typeof currentUrl === "string" && /^blob:/i.test(currentUrl)
            ? "ERR_BLOB_FETCH"
            : "ERR_FETCH";
        err.cause = fetchError;
        throw err;
      }
      setActive(false);

      if (!resp.ok) {
        console.error("[Download] Fetch failed before browser save", {
          requestId,
          attempt,
          filename,
          status: resp.status,
          statusText: resp.statusText || null,
          omitCookies,
        });
        const err = new Error(
          `HTTP ${resp.status} ${resp.statusText || ""}`.trim(),
        );
        err.code = "ERR_HTTP";
        throw err;
      }

      const totalBytes = Number(resp.headers.get("content-length")) || 0;
      let blob;
      if (resp.body && typeof options.onProgress === "function") {
        const reader = resp.body.getReader();
        const chunks = [];
        let loadedBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          loadedBytes += value.byteLength;
          options.onProgress({
            phase: "fetch",
            progress: totalBytes
              ? Math.min(1, loadedBytes / totalBytes)
              : null,
            loaded: loadedBytes,
            total: totalBytes,
          });
        }
        blob = new Blob(chunks, {
          type: resp.headers.get("content-type") || "application/octet-stream",
        });
      } else {
        blob = await resp.blob();
      }
      if (!blob || blob.size === 0) {
        console.error("[Download] Fetch returned an empty blob", {
          requestId,
          attempt,
          filename,
          blobSize: blob?.size ?? 0,
          contentType: blob?.type || null,
        });
        const err = new Error("Empty file");
        err.code = "ERR_EMPTY_BLOB";
        throw err;
      }

      const blobUrl = URL.createObjectURL(blob);

      try {
        options.onProgress?.({ phase: "save", progress: 0 });
        // ask background to save to disk
        // When native download is enabled, force saveAs: false to prevent save dialog
        downloadRecovery.saveStarted(requestId);
        postBlobDownloadRequest({
          id: requestId,
          blobUrl,
          filename,
          showFolderPicker,
        });

        const res = await waitForBlobDownloadResponse(requestId, 25000);
        downloadRecovery.saveResponded(requestId, res);

        // always revoke, regardless of result
        try {
          URL.revokeObjectURL(blobUrl);
        } catch (e) {
          if (AppState?.debug?.active)
            console.warn("⚠️ Failed to revoke blob URL:", e);
        }

        if (res?.success) {
          AppState.sessionHasConfirmedDownloads = true;
          if (Number.isInteger(res.downloadId)) {
            const pending = AppState.ui.reviewPendingDownloadIds || [];
            AppState.ui.reviewPendingDownloadIds = [...new Set([...pending, res.downloadId])].slice(-50);
            AppState.ui.reviewStatusRetries = 0;
          }
          options.onProgress?.({ phase: "save", progress: 1 });
          return true;
        }

        console.error("[Download] Browser save request failed", {
          requestId,
          attempt,
          filename,
          code: res?.code || null,
          error: res?.error || res?.message || "Unknown download error",
        });

        const err = new Error(res?.error || "Unknown download error");
        err.code = res?.code || "ERR_UNKNOWN";
        throw err;
      } catch (e) {
        // ensure blobUrl is revoked if inner try failed before revoke
        try {
          URL.revokeObjectURL(blobUrl);
        } catch {}
        throw e;
      }
    } catch (err) {
      console.error("[Download] Automatic save attempt failed", {
        requestId,
        attempt,
        maxRetries,
        filename,
        omitCookies,
        url:
          typeof currentUrl === "string"
            ? currentUrl.slice(0, 160)
            : typeof currentUrl,
        code: err?.code || null,
        error: err?.message || String(err),
      });
      setActive(false);
      if (AppState?.debug?.active)
        console.warn(
          `❌ Download error [attempt ${attempt}/${maxRetries}]`,
          err,
        );

      if (err?.code === "ERR_EXTENSION_RELOADED") {
        const refresh = await showExtensionReloadedModal();
        stopActiveBatchDownload();
        if (refresh) window.location.reload();
        throw createDownloadActionError(
          refresh ? DOWNLOAD_ACTION_CODES.refreshPage : DOWNLOAD_ACTION_CODES.stopBatch,
          "The extension was updated or reloaded while this page was open.",
        );
      }

      if (attempt < maxRetries) {
        if (getFreshUrl) {
          try {
            const refreshedUrl = await getFreshUrl({
              attempt,
              error: err,
              url: currentUrl,
              filename,
            });

            if (typeof refreshedUrl === "string" && refreshedUrl.trim()) {
              activeUrl = refreshedUrl.trim();

              if (AppState?.debug?.active || activeUrl !== currentUrl) {
                console.warn("[Download] Refreshed source URL before retry", {
                  requestId,
                  attempt,
                  filename,
                  previousUrl:
                    typeof currentUrl === "string"
                      ? currentUrl.slice(0, 160)
                      : typeof currentUrl,
                  nextUrl: activeUrl.slice(0, 160),
                  changed: activeUrl !== currentUrl,
                  code: err?.code || null,
                });
              }
            }
          } catch (resolverError) {
            console.error(
              "[Download] Failed to refresh source URL before retry",
              {
                requestId,
                attempt,
                filename,
                error: resolverError?.message || String(resolverError),
              },
            );
          }
        }

        if (AppState?.debug?.active) {
          console.warn("[Download] Retrying automatic save", {
            requestId,
            currentAttempt: attempt,
            nextAttempt: attempt + 1,
            nextAttemptOmitCookies: attempt + 1 === 2,
            filename,
            urlChanged: activeUrl !== currentUrl,
          });
        }
        attempt += 1;
        continue; // retry
      }

      if (options.allowFailureModal === false) {
        throw err;
      }

      if (typeof options.recoverAfterFailure === "function") {
        try {
          options.onProgress?.({ phase: "fallback", progress: null });
          if (await options.recoverAfterFailure(err)) return true;
        } catch (recoveryError) {
          console.warn("[Download] fallback-fix-failed", {
            code: recoveryError?.code || null,
            error: recoveryError?.message || String(recoveryError),
          });
        }
      }

      // final failure path -> optional fallback
      if (AppState?.downloadPreferences?.skipFailedDownloads) {
        console.error(
          "[Download] Exhausted automatic save attempts; skipping failed download",
          {
            requestId,
            filename,
            code: err?.code || null,
            error: err?.message || String(err),
          },
        );
        // propagate the real error up
        throw err;
      }

      console.error(
        "[Download] Exhausted automatic save attempts; using manual fallback",
        {
          requestId,
          filename,
          code: err?.code || null,
          error: err?.message || String(err),
          url:
            typeof currentUrl === "string"
              ? currentUrl.slice(0, 160)
              : typeof currentUrl,
        },
      );

      const nextAction = await showDownloadFailureModal({
        filename,
        url: currentUrl,
        error: err,
        media: options.media,
      });

      if (nextAction === "retry-file") {
        attempt = 1;
        continue;
      }

      if (nextAction === "refresh-page") {
        stopActiveBatchDownload();
        try {
          window.location.reload();
        } catch {}
        throw createDownloadActionError(
          DOWNLOAD_ACTION_CODES.refreshPage,
          "Refreshing page after failed download.",
        );
      }

      if (nextAction === "manual-save") {
        throw createDownloadActionError(
          DOWNLOAD_ACTION_CODES.manualSave,
          "Opened manual save in a new tab.",
        );
      }

      if (nextAction === "skip-file") {
        throw createDownloadActionError(
          DOWNLOAD_ACTION_CODES.skipFile,
          "Skipped failed download.",
        );
      }

      if (nextAction === "stop-batch") {
        stopActiveBatchDownload();
        throw createDownloadActionError(
          DOWNLOAD_ACTION_CODES.stopBatch,
          "Stopped batch after failed download.",
        );
      }

      throw createDownloadActionError(
        DOWNLOAD_ACTION_CODES.cancel,
        "Cancelled failed download fallback.",
      );
    }
  }

  // should be unreachable
  const unreachable = new Error("Unreachable state");
  unreachable.code = "ERR_UNREACHABLE";
  throw unreachable;
}

export function displayFoundUrls({ forced } = {}) {
  try {
    if (AppState.debug.active) {
      console.log("ettvdebugger: displayFoundUrls called", { forced });
    }

    const pageInfo = syncPlaylistStateWithLocation();

    const items = getRenderableItemsForCurrentPage(pageInfo);
    const metas = items
      .filter((it) => !isSkippedAd(it))
      .map((media, idx) => buildVideoLinkMeta(media, idx));

    AppState.allDirectLinks = metas;

    if (forced)
      // Update the button regardless.
      // TODO: If this causes some bugs, remove it
      updateDownloadButtonLabelSimple();
    if (AppState.ui.isDownloaderClosed) return hideDownloader();
    // Think about cases the user moves to another page while downloading
    // They are not seing any progress on the downloader, re-render it
    if (
      (AppState.downloading.isActive ||
        AppState.downloading.isDownloadingAll) &&
      document.getElementById(DOM_IDS.DOWNLOADER_WRAPPER)
    ) {
      if (AppState.debug.active) {
        console.log(
          "ettvdebugger: Downloader is active or downloading all, not re-rendering",
          {
            forced,
            isActive: AppState.downloading.isActive,
            isDownloadingAll: AppState.downloading.isDownloadingAll,
          },
        );
      }
      return;
    }

    const hashToDisplay = getDisplayedItemsHash(items);
    const path = window.location.pathname;
    if (
      !forced &&
      AppState.displayedState.itemsHash === hashToDisplay &&
      AppState.displayedState.path === path
    ) {
      if (AppState.debug.active) {
        console.log("ettvdebugger: No changes detected, skipping re-render", {
          forced,
          isEqHash: AppState.displayedState.itemsHash === hashToDisplay,
          itemHash: AppState.displayedState.itemsHash,
          hashToDisplay,
          path: AppState.displayedState.path,
          items,
        });
      }
      return;
    } else {
      // console why changes are detected

      if (AppState.debug.active) {
        if (forced) {
          console.log("ettvdebugger: Forced re-render");
        }
        if (AppState.displayedState.itemsHash !== hashToDisplay) {
          console.log("ettvdebugger: Items hashToDisplay changed", {
            old: AppState.displayedState.itemsHash,
            new: hashToDisplay,
          });
        } else if (AppState.displayedState.path !== path) {
          console.log("ettvdebugger: Path changed", {
            old: AppState.displayedState.path,
            new: path,
          });
        } else {
          // This is a fallback, should not happen if the logic is correct
          console.warn("ettvdebugger: Unexpected state, re-rendering anyway");
        }
        console.log("ettvdebugger: Changes detected, re-rendering");
      }
    }

    if (document.body instanceof Node) {
      if (items.length === 0) {
        const emptyListEl =
          updateDownloaderList([], hashToDisplay) || createDownloaderWrapper();

        if (emptyListEl instanceof Node) {
          document.body?.appendChild(emptyListEl);
        } else {
          console.warn(
            "❌ updateDownloaderList did not return a Node emptyListEl",
            emptyListEl,
          );
        }
        return;
      }

      const listEl = updateDownloaderList(metas, hashToDisplay);

      if (listEl instanceof Node) {
        document.body?.appendChild(listEl);
      } else {
        console.warn(
          "❌ updateDownloaderList did not return a Node listEl",
          listEl,
        );
      }
    } else {
      console.warn(
        "Something very unexpected happened(Document Body Not Available). If downloader fails, refresh this page!",
        document?.body,
      );
    }
  } catch (err) {
    console.warn("Display found urls crashed =============== ", err);
    // Fallback: ensure at least the "Open" button is visible so the UI is never
    // completely invisible when the extension is enabled.
    if (
      !document.getElementById(DOM_IDS.DOWNLOADER_WRAPPER) &&
      !document.getElementById(DOM_IDS.SHOW_DOWNLOADER)
    ) {
      try {
        hideDownloader();
      } catch (fallbackErr) {
        console.warn("Fallback hideDownloader also failed", fallbackErr);
      }
    }
  }
}

export function sendBasicBlobDownloadRequest(payload) {
  const sanitizedFilename = sanitizeDownloadFilename(payload?.filename);

  window.postMessage(
    {
      type: "BLOB_DOWNLOAD_REQUEST",
      payload: {
        ...payload,
        filename: sanitizedFilename,
      },
    },
    "*",
  );
}

// Batch download
export async function downloadAllLinks(mainBtn, options = {}) {
  const links = options.links?.length ? options.links : AppState.allDirectLinks || [];
  return runRecoveryOperation(links, { kind: options.batchType || "all" },
    () => downloadAllLinksAttempt(mainBtn, options));
}

async function downloadAllLinksAttempt(mainBtn, options = {}) {
  if (AppState.debug.active)
    console.log("ettvdebugger: Starting batch download");

  // Check if this is a user-triggered download (not from scrapper auto-batch)
  const isUserTriggered = !AppState.scrapperDetails.isAutoBatchDownloading;
  const batchType = ["playlist", "episodes", "collection"].includes(options.batchType) ? options.batchType : "all";
  const providedLinks = Array.isArray(options.links) ? options.links : [];
  const links = providedLinks.length
    ? providedLinks
    : AppState.allDirectLinks || [];
  const batchUrls = links
    .map((media) => (typeof media?.url === "string" ? media.url.trim() : ""))
    .filter(Boolean);
  const completedLinks = new Set(links
    .filter(media => AppState.downloadedURLs.includes(media.url))
    .map(media => media.videoId || media.url));
  const getCompletedLinkCount = () => completedLinks.size;

  AppState.downloading.isActive = true;
  AppState.downloading.isDownloadingAll = true;
  AppState.downloading.pausedAll = false;
  AppState.downloading.batchType = batchType;
  AppState.downloading.activeBatchUrls = batchUrls;
  AppState.downloadPreferences.autoScrollMode = "off"; // Turn off scroll for now.
  updateBatchDownloadProgress({ batchTotal: links.length, batchIndex: 1, settled: 0, unit: "posts", phase: "prepare", progress: null });
  updateBatchDownloadProgress({ batchTotal: links.length, batchIndex: 1, settled: 0, unit: batchType === "episodes" ? "episodes" : "posts", phase: "prepare", progress: null });

  let newVideoDownloadedCount = 0;
  let hasImage = false;
  let stoppedByUser = false;

  try {
    console.log("DEBUG_DL_ALLA before loop ", links.length);
    for (let i = 0; i < links.length; i++) {
      updateBatchDownloadProgress({ batchIndex: i + 1, settled: i, phase: AppState.downloading.pausedAll || AppState.scrapperDetails.paused ? "paused" : "prepare", progress: null });
      if (!AppState.downloading.isDownloadingAll) {
        stoppedByUser = true;
        updateDownloadButtonLabel(mainBtn, "Batch stopped");
        break;
      }

      // Respect pause state:
      if (!isUserTriggered) {
        // Scrapper auto-batch pause
        while (AppState.scrapperDetails.paused) await sleep(800);
      } else {
        // Manual "Download All" pause
        while (AppState.downloading.pausedAll) await sleep(800);
      }

      if (!AppState.downloading.isDownloadingAll) {
        stoppedByUser = true;
        updateDownloadButtonLabel(mainBtn, "Batch stopped");
        break;
      }

      const media = await prepareBatchMediaForDownload(links[i]);

      // Skip if saved in this session
      if (AppState.downloadedURLs.includes(media.url)) {
        downloadRecovery.skip(media);
        console.log(
          "DEBUG_DL_ALLA inside loop url saved for",
          media.videoId,
          media.isImage,
        );
        continue;
      }

      // Note: Skip check for already-downloaded items is now handled in downloadSingleMedia
      // before calling downloadURLToDisk, so we don't need to check here

      try {
        updateDownloadButtonLabelSimple();
        const result = await (!media.isImage
          ? downloadSingleMedia(media, {
              experimentalHd:
                AppState.downloadPreferences.experimentalHd,
            })
          : downloadAllPostImagesHandler(null, media));

        const didDownload = media.isImage ? result > 0 : result !== false;
        if (!didDownload) continue;

        AppState.downloadedURLs.push(media.url);
        completedLinks.add(media.videoId || media.url);

        // Load confirmed downloaded urls
        AppState.leaderboard.newlyConfirmedMedia.push(media);
        console.log(
          "DEBUG_DL_ALLA inside loop strategy: ",
          media.isImage,
          !media.isImage
            ? downloadSingleMedia.name
            : downloadAllPostImagesHandler.name,
        );
        if (media.isImage) hasImage = true;
        newVideoDownloadedCount += 1;
      } catch (err) {
        if (isStopBatchError(err)) {
          stoppedByUser = true;
          updateDownloadButtonLabel(mainBtn, "Batch stopped");
          break;
        }

        console.log("DEBUG_DL_ALLA inside loop failed: ", err);
        if (AppState.debug.active) console.warn(err);
        updateDownloadButtonLabel(mainBtn, `Error at ${i + 1}/${links.length}`);
      }
    }

    AppState.downloading.isActive = false;
    AppState.downloading.isDownloadingAll = false;
    AppState.downloading.pausedAll = false;
  } catch (error) {
    if (newVideoDownloadedCount) {
      updateAllTimeDownloadsAndLeaderBoard(AppState.displayedState.itemsHash);
    }
    console.error("DEBUG_DL_ALLA outside failed", {
      error: error?.message || String(error),
      code: error?.code || null,
      downloadedCount: newVideoDownloadedCount,
      stoppedByUser,
    });
    if (AppState.debug.active) console.warn(error);
  } finally {
    AppState.downloading.isActive = false;
    AppState.downloading.isDownloadingAll = false;
    AppState.downloading.pausedAll = false;
    AppState.downloading.batchProgress = null;
    updateDownloadButtonLabelSimple();
  }

  console.log("DEBUG_DL_ALLA exited loop 2 ", links.length);

  const completedLinkCount = getCompletedLinkCount();

  if (stoppedByUser) {
    updateDownloadButtonLabel(
      mainBtn,
      batchType === "collection" ? `Stopped collection after ${completedLinkCount} posts` : batchType === "episodes" ? `Stopped after ${completedLinkCount} episodes` : completedLinkCount
        ? batchType === "playlist"
          ? `Stopped playlist after ${completedLinkCount} download${
              completedLinkCount > 1 ? "s" : ""
            }`
          : `Stopped after ${completedLinkCount} Download${
              completedLinkCount > 1 ? "s" : ""
            }`
        : batchType === "playlist"
          ? "Playlist download stopped"
          : "Batch stopped",
    );
  } else if (!newVideoDownloadedCount && completedLinkCount > 0) {
    updateDownloadButtonLabel(
      mainBtn,
      batchType === "collection" ? `Collection already downloaded (${completedLinkCount})` : batchType === "episodes" ? `Episodes already downloaded (${completedLinkCount})` : batchType === "playlist"
        ? `Playlist already downloaded (${completedLinkCount})`
        : `All ${completedLinkCount} Post${
            completedLinkCount > 1 ? "s" : ""
          } Already Downloaded!`,
    );
  } else {
    updateDownloadButtonLabel(
      mainBtn,
      batchType === "collection" ? `Downloaded collection (${completedLinkCount} posts)` : batchType === "episodes" ? `Downloaded ${completedLinkCount} episodes` : batchType === "playlist"
        ? `Downloaded playlist (${completedLinkCount})`
        : `Downloaded ${completedLinkCount} Posts!`,
    );
    if (AppState.downloadPreferences.includeCSV) {
      saveCSVFile(links);
    }
    updateAllTimeDownloadsAndLeaderBoard(options.progressKey || AppState.displayedState.itemsHash);
    if (
      AppState.scrapperDetails.scrappingStage != "downloading" &&
      newVideoDownloadedCount &&
      AppState.sessionHasConfirmedDownloads
    ) {
      showCelebration(
        "downloads",
        getRandomDownloadSuccessMessage(
          !hasImage ? "video" : "post",
          newVideoDownloadedCount,
        ),
        newVideoDownloadedCount,
      );
    }
  }
  AppState.downloading.isDownloadingAll = false;
  AppState.downloading.isActive = false;
  AppState.downloading.pausedAll = false;
  AppState.downloading.batchType = null;
  AppState.downloading.activeBatchUrls = [];
  const showRateDonateOn = !stoppedByUser && scheduleReviewPopup();
  showStatsSpan();

  if (AppState.scrapperDetails.scrappingStage == "downloading") {
    AppState.scrapperDetails.scrappingStage = "completed";
    AppState.scrapperDetails.selectedTab = null;
    localStorage.setItem(
      STORAGE_KEYS.SCRAPPER_DETAILS,
      JSON.stringify(AppState.scrapperDetails),
    );
    if (!showRateDonateOn)
      showCelebration("downloads", showRandomScraperDone());
  }
  return { stopped: stoppedByUser };
}

export function getSavedTemplates() {
  try {
    return (
      JSON.parse(localStorage.getItem(STORAGE_KEYS.FULL_PATH_TEMPLATES)) || []
    );
  } catch {
    return [];
  }
}

export function getPresetTemplates() {
  return FILE_STORAGE_LOCATION_TEMPLATE_PRESETS;
}

export function getDefaultPresetTemplate() {
  return FILE_STORAGE_LOCATION_TEMPLATE_PRESETS.find((it) => it.isDefault);
}
export function getRecommendedPresetTemplate() {
  return FILE_STORAGE_LOCATION_TEMPLATE_PRESETS.find((it) => it.isRecommended);
}
export function saveTemplates(templates) {
  localStorage.setItem(
    STORAGE_KEYS.FULL_PATH_TEMPLATES,
    JSON.stringify(templates),
  );
}

export function saveSelectedTemplate() {
  localStorage.setItem(
    STORAGE_KEYS.SELECTED_FULL_PATH_TEMPLATE,
    JSON.stringify(AppState.downloadPreferences.fullPathTemplate),
  );
  localStorage.setItem(
    STORAGE_KEYS.SELECTED_BULK_PATH_TEMPLATE,
    JSON.stringify(AppState.downloadPreferences.bulkPathTemplate ?? null),
  );
}

/**
 * Check if the active template is the recommended one and upgrade it if needed
 * This ensures users get the latest recommended template features automatically
 */
export function checkAndUpgradeRecommendedTemplate() {
  try {
    const activeTemplate = AppState.downloadPreferences.fullPathTemplate;
    const recommendedTemplate = getRecommendedPresetTemplate();

    // Only proceed if the active template is the recommended one (by label)
    if (!activeTemplate || !recommendedTemplate) return false;
    if (activeTemplate.label !== recommendedTemplate.label) return false;

    // Check if the template string matches (if it does, no upgrade needed)
    if (activeTemplate.template === recommendedTemplate.template) return false;

    // Template needs upgrade - update it
    const updatedTemplate = {
      ...recommendedTemplate,
      // Preserve any custom properties the user might have added
      ...activeTemplate,
      // But override with the latest template and example
      template: recommendedTemplate.template,
      example: recommendedTemplate.example,
    };

    // Update AppState
    AppState.downloadPreferences.fullPathTemplate = updatedTemplate;

    // Update in saved templates if it exists there
    const savedTemplates = getSavedTemplates();
    const templateIndex = savedTemplates.findIndex(
      (t) => t.label === recommendedTemplate.label,
    );
    if (templateIndex !== -1) {
      savedTemplates[templateIndex] = updatedTemplate;
      saveTemplates(savedTemplates);
    }

    // Save the selected template
    saveSelectedTemplate();

    // Show toast notification
    showToast(
      t("templateTitle"),
      t("templateUpdated", { name: recommendedTemplate.label }),
      6000,
    );

    return true;
  } catch (error) {
    console.error("Error upgrading recommended template:", error);
    return false;
  }
}

export function updateAllTimeDownloadsAndLeaderBoard(dataHash) {
  console.log("LEADERBOARD 🚀 started", dataHash);

  if (AppState.leaderboard.currentlyUpdating) {
    if (AppState.debug.active) {
      console.log(
        "LEADERBOARD ⚠️ Skipping — update already in progress",
        AppState.leaderboard.lastUpdateHash,
        dataHash,
      );
    }
    return;
  }

  if (
    AppState.leaderboard.lastUpdateHash &&
    AppState.leaderboard.lastUpdateHash === dataHash
  ) {
    if (AppState.debug.active) {
      console.log(
        "LEADERBOARD ⚠️ Skipping — hash already processed",
        AppState.leaderboard.lastUpdateHash,
        dataHash,
      );
    }
    return;
  }

  AppState.leaderboard.currentlyUpdating = true;
  AppState.leaderboard.lastUpdateHash = dataHash;

  try {
    const weekId = getCurrentWeekId();
    const newlyConfirmed = AppState.leaderboard.newlyConfirmedMedia || [];
    const newCount = newlyConfirmed.length;

    // All-time count
    const prevAllTime = Number(
      localStorage.getItem(STORAGE_KEYS.DOWNLOADS_ALL_TIME_COUNT) || 0,
    );
    const updatedAllTime = prevAllTime + newCount;
    AppState.leaderboard.allTimeDownloadsCount = updatedAllTime;
    localStorage.setItem(STORAGE_KEYS.DOWNLOADS_ALL_TIME_COUNT, updatedAllTime);

    // === FIX: Weekly counter as object { weekId, count }
    const weekDataRaw = localStorage.getItem(
      STORAGE_KEYS.DOWNLOADS_WEEKLY_DATA,
    );
    let weekData = { count: 0, weekId };

    if (weekDataRaw) {
      try {
        const parsed = JSON.parse(weekDataRaw);
        if (parsed.weekId === weekId) {
          weekData = parsed;
        }
      } catch {
        // Fallback to reset if invalid JSON
      }
    }

    weekData.count += newCount;

    AppState.leaderboard.weekDownloadsData = weekData;
    localStorage.setItem(
      STORAGE_KEYS.DOWNLOADS_WEEKLY_DATA,
      JSON.stringify(weekData),
    );

    // Leaderboards
    const allTimeMap = JSON.parse(
      localStorage.getItem(STORAGE_KEYS.DOWNLOADS_LEADERBOARD_ALL_TIME) || "{}",
    );
    const weeklyMap = JSON.parse(
      localStorage.getItem(STORAGE_KEYS.DOWNLOADS_LEADERBOARD_WEEKLY) || "{}",
    );

    newlyConfirmed
      .filter((it) => !it.isTrackedAsDownloaded)
      .forEach((media) => {
        media.isTrackedAsDownloaded = true;

        const authorId = media.authorId || "--unknown--";
        const username = authorId;

        // All-time leaderboard
        if (allTimeMap[authorId]) {
          allTimeMap[authorId].count += 1;
          allTimeMap[authorId].lastUpdatedAt = weekId;
        } else {
          allTimeMap[authorId] = {
            count: 1,
            username,
            lastUpdatedAt: weekId,
          };
        }

        // Weekly leaderboard
        if (!weeklyMap[weekId]) weeklyMap[weekId] = {};
        if (weeklyMap[weekId][authorId]) {
          weeklyMap[weekId][authorId].count += 1;
        } else {
          weeklyMap[weekId][authorId] = { count: 1, username };
        }
      });

    // === Trim old weeks
    const sortedWeekIds = Object.keys(weeklyMap).sort();
    if (sortedWeekIds.length > DATA_PRUNE_MAX_WEEKS_TO_KEEP) {
      const weeksToDelete = sortedWeekIds.slice(
        0,
        sortedWeekIds.length - DATA_PRUNE_MAX_WEEKS_TO_KEEP,
      );
      for (const oldWeek of weeksToDelete) {
        delete weeklyMap[oldWeek];
      }
    }

    // === Prune inactive authors
    for (const [authorId, authorData] of Object.entries(allTimeMap)) {
      const { count, lastUpdatedAt } = authorData;
      const isLowCount = count < PRUNE_LOW_DOWNLOADS_COUNT;
      const isStale =
        weeksSince(lastUpdatedAt, weekId) >
        PRUNE_AFTER_MAX_WEEKS_OF_LOW_DOWNLOADS;

      if (isLowCount && isStale) {
        delete allTimeMap[authorId];
        for (const wId of Object.keys(weeklyMap)) {
          delete weeklyMap[wId][authorId];
        }
        if (AppState.debug.active) {
          console.log(
            `LEADERBOARD 🧹 Pruned ${authorId} — count=${count}, last active ${lastUpdatedAt}`,
          );
        }
      }
    }

    // Save updated maps
    localStorage.setItem(
      STORAGE_KEYS.DOWNLOADS_LEADERBOARD_ALL_TIME,
      JSON.stringify(allTimeMap),
    );
    localStorage.setItem(
      STORAGE_KEYS.DOWNLOADS_LEADERBOARD_WEEKLY,
      JSON.stringify(weeklyMap),
    );

    // Did this user get into another all time tier?
    const currentProgressLevel = AppState.currentTierProgress.downloads || 0;
    const newTier = getUserDownloadsCurrentTier(
      AppState.leaderboard.allTimeDownloadsCount,
    );
    const newTierLevel = newTier.min;
    if (newTierLevel > currentProgressLevel) {
      // Save state
      try {
        AppState.currentTierProgress.downloads = newTierLevel;
        localStorage.setItem(
          STORAGE_KEYS.CURRENT_TIER_PROGRESS,
          JSON.stringify(AppState.currentTierProgress),
        );

        showCelebration(
          "tier",
          getTierHypeMessageDownloads(newTier),
          newTier.min,
        );
      } catch (err) {
        console.log("Error displaying confetti", err);
      }
    }

    if (AppState.debug.active) {
      console.log("LEADERBOARD ✅ Update complete", {
        allTime: allTimeMap,
        weekly: weeklyMap[weekId],
        updatedAllTime,
        updatedWeekly: weekData.count,
        weekId,
      });
    }
  } catch (err) {
    if (AppState.debug.active) {
      console.error("LEADERBOARD ❌ Error during update", err);
    }
  } finally {
    AppState.leaderboard.currentlyUpdating = false;
  }
}

export function updateAllTimeRecommendationsLeaderBoard(dataHash) {
  console.log("RECOMMENDATIONS 🚀 started", dataHash);

  if (AppState.recommendationsLeaderboard.currentlyUpdating) {
    if (AppState.debug.active) {
      console.log(
        "RECOMMENDATIONS ⚠️ Skipping — update already in progress",
        AppState.recommendationsLeaderboard.lastUpdateHash,
        dataHash,
      );
    }
    return;
  }

  if (
    AppState.recommendationsLeaderboard.lastUpdateHash &&
    AppState.recommendationsLeaderboard.lastUpdateHash === dataHash
  ) {
    if (AppState.debug.active) {
      console.log(
        "RECOMMENDATIONS ⚠️ Skipping — hash already processed",
        dataHash,
      );
    }
    return;
  }

  AppState.recommendationsLeaderboard.currentlyUpdating = true;
  AppState.recommendationsLeaderboard.lastUpdateHash = dataHash;

  try {
    const weekId = getCurrentWeekId();
    const newlyRecommended =
      AppState.recommendationsLeaderboard.newlyRecommendedUrls || [];
    const newCount = newlyRecommended.length;

    const prevAllTime = Number(
      localStorage.getItem(STORAGE_KEYS.RECOMMENDATIONS_ALL_TIME_COUNT) || 0,
    );
    const updatedAllTime = prevAllTime + newCount;

    // === FIX: Weekly object instead of just number
    const weekDataRaw = localStorage.getItem(
      STORAGE_KEYS.RECOMMENDATIONS_WEEKLY_DATA,
    );
    let weekData = { count: 0, weekId };

    if (weekDataRaw) {
      try {
        const parsed = JSON.parse(weekDataRaw);
        if (parsed.weekId === weekId) {
          weekData = parsed;
        }
      } catch {
        // invalid json, fall back to reset
      }
    }

    weekData.count += newCount;
    AppState.recommendationsLeaderboard.allTimeRecommendationsCount =
      updatedAllTime;
    AppState.recommendationsLeaderboard.weekRecommendationsData = weekData;

    localStorage.setItem(
      STORAGE_KEYS.RECOMMENDATIONS_ALL_TIME_COUNT,
      updatedAllTime,
    );
    if (weekData.weekId == "missing")
      throw Error("Tried to save missing to db::");
    localStorage.setItem(
      STORAGE_KEYS.RECOMMENDATIONS_WEEKLY_DATA,
      JSON.stringify(weekData),
    );

    const allTimeMap = JSON.parse(
      localStorage.getItem(STORAGE_KEYS.RECOMMENDATIONS_LEADERBOARD_ALL_TIME) ||
        "{}",
    );
    const weeklyMap = JSON.parse(
      localStorage.getItem(STORAGE_KEYS.RECOMMENDATIONS_LEADERBOARD_WEEKLY) ||
        "{}",
    );

    // === Apply updates
    newlyRecommended.forEach((media) => {
      if (media.isTrackedAsRecommended) return;
      media.isTrackedAsRecommended = true;

      const authorId = media.authorId || "--unknown--";
      const username = authorId;

      // All-time
      if (allTimeMap[authorId]) {
        allTimeMap[authorId].count += 1;
        allTimeMap[authorId].lastUpdatedAt = weekId;
      } else {
        allTimeMap[authorId] = {
          count: 1,
          username,
          lastUpdatedAt: weekId,
        };
      }

      // Weekly
      if (!weeklyMap[weekId]) weeklyMap[weekId] = {};
      if (weeklyMap[weekId][authorId]) {
        weeklyMap[weekId][authorId].count += 1;
      } else {
        weeklyMap[weekId][authorId] = { count: 1, username };
      }
    });

    // === Trim old weeks
    const sortedWeekIds = Object.keys(weeklyMap).sort();
    if (sortedWeekIds.length > DATA_PRUNE_MAX_WEEKS_TO_KEEP) {
      const weeksToDelete = sortedWeekIds.slice(
        0,
        sortedWeekIds.length - DATA_PRUNE_MAX_WEEKS_TO_KEEP,
      );
      for (const oldWeek of weeksToDelete) {
        delete weeklyMap[oldWeek];
      }
    }

    // === Prune stale users
    for (const [authorId, authorData] of Object.entries(allTimeMap)) {
      const { count, lastUpdatedAt } = authorData;
      const isLowCount = count < PRUNE_LOW_DOWNLOADS_COUNT;
      const isStale =
        weeksSince(lastUpdatedAt, weekId) >
        PRUNE_AFTER_MAX_WEEKS_OF_LOW_DOWNLOADS;

      if (isLowCount && isStale) {
        delete allTimeMap[authorId];
        for (const wId of Object.keys(weeklyMap)) {
          delete weeklyMap[wId][authorId];
        }
        if (AppState.debug.active) {
          console.log(
            `RECOMMENDATIONS 🧹 Pruned ${authorId} — count=${count}, last active ${lastUpdatedAt}`,
          );
        }
      }
    }

    // Persist updates
    localStorage.setItem(
      STORAGE_KEYS.RECOMMENDATIONS_LEADERBOARD_ALL_TIME,
      JSON.stringify(allTimeMap),
    );
    localStorage.setItem(
      STORAGE_KEYS.RECOMMENDATIONS_LEADERBOARD_WEEKLY,
      JSON.stringify(weeklyMap),
    );

    // Did this user get into another all time tier?
    const currentProgressLevel =
      AppState.currentTierProgress.recommendations || 0;
    const newTier = getUserRecommendationsCurrentTier(
      AppState.recommendationsLeaderboard.allTimeRecommendationsCount,
    );
    const newTierLevel = newTier.min;
    if (newTierLevel > currentProgressLevel) {
      // Save state
      try {
        AppState.currentTierProgress.recommendations = newTierLevel;
        localStorage.setItem(
          STORAGE_KEYS.CURRENT_TIER_PROGRESS,
          JSON.stringify(AppState.currentTierProgress),
        );
        showCelebration(
          "tier",
          getTierHypeMessageRecommendations(newTier),
          newTier.min,
        );
      } catch (err) {
        console.log("Error displaying confetti", err);
      }
    }

    if (AppState.debug.active) {
      console.log("RECOMMENDATIONS ✅ Update complete", {
        allTime: allTimeMap,
        weekly: weeklyMap[weekId],
        updatedAllTime,
        updatedWeekly: weekData.count,
        weekId,
      });
    }
  } catch (err) {
    if (AppState.debug.active) {
      console.error("RECOMMENDATIONS ❌ Error during update", err);
    }
  } finally {
    AppState.recommendationsLeaderboard.currentlyUpdating = false;
  }
}

function weeksSince(pastWeekId, currentWeekId) {
  const [pastY, pastW] = pastWeekId.split("-W").map(Number);
  const [currY, currW] = currentWeekId.split("-W").map(Number);
  return (currY - pastY) * 52 + (currW - pastW);
}

export function getAllTimeLeaderBoardList(top = 5) {
  const raw = localStorage.getItem(STORAGE_KEYS.DOWNLOADS_LEADERBOARD_ALL_TIME);
  if (!raw) return [];

  try {
    const leaderboardMap = JSON.parse(raw);

    return Object.entries(leaderboardMap)
      .map(([authorId, data]) => ({
        authorId,
        username: data.username || authorId,
        count: Number(data.count) || 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, top);
  } catch (err) {
    console.error("LEADERBOARD ❌ Failed to parse all-time leaderboard", err);
    return [];
  }
}

export function getWeeklyLeaderBoardList(weekId = getCurrentWeekId(), top = 5) {
  const raw = localStorage.getItem(STORAGE_KEYS.DOWNLOADS_LEADERBOARD_WEEKLY);
  if (!raw) return [];

  try {
    const weeklyMap = JSON.parse(raw);
    const weekData = weeklyMap[weekId] || {};

    return Object.entries(weekData)
      .map(([authorId, data]) => ({
        authorId,
        username: data.username || authorId,
        count: Number(data.count) || 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, top);
  } catch (err) {
    console.error("LEADERBOARD ❌ Failed to parse weekly leaderboard", err);
    return [];
  }
}

// Accurate ISO week-based ID (e.g., "2025-W32")
export function getCurrentWeekId() {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  const dayOfYear = Math.floor((now - start + 86400000) / 86400000); // +1 day to fix UTC offset
  const jan1Day = start.getUTCDay() || 7;
  const week = Math.ceil((dayOfYear + jan1Day - 1) / 7);
  return `${now.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export function getAllTimeRecommendationsLeaderBoardList(top = 5) {
  const raw = localStorage.getItem(
    STORAGE_KEYS.RECOMMENDATIONS_LEADERBOARD_ALL_TIME,
  );
  if (!raw) return [];

  try {
    const leaderboardMap = JSON.parse(raw);
    return Object.entries(leaderboardMap)
      .map(([authorId, data]) => ({
        authorId,
        username: data.username || authorId,
        count: Number(data.count) || 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, top);
  } catch (err) {
    console.error("RECOMMENDATION LEADERBOARD ❌ parse failed", err);
    return [];
  }
}

export function getWeeklyRecommendationsLeaderBoardList(
  weekId = getCurrentWeekId(),
  top = 5,
) {
  const raw = localStorage.getItem(
    STORAGE_KEYS.RECOMMENDATIONS_LEADERBOARD_WEEKLY,
  );
  if (!raw) return [];

  try {
    const weeklyMap = JSON.parse(raw);
    const weekData = weeklyMap[weekId] || {};

    return Object.entries(weekData)
      .map(([authorId, data]) => ({
        authorId,
        username: data.username || authorId,
        count: Number(data.count) || 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, top);
  } catch (err) {
    console.error("RECOMMENDATION WEEKLY ❌ parse failed", err);
    return [];
  }
}

function localizedTier(tier, thresholds) {
  return { ...tier, name: t("level", { count: thresholds.findIndex(candidate => candidate.min === tier.min) + 1 }) };
}

export function getUserDownloadsCurrentTier(totalCount) {
  return localizedTier(
    [...DOWNLOAD_TIER_THRESHOLDS]
      .reverse()
      .find((t) => totalCount >= t.min) || {
      name: "Novice 🫠",
      emoji: "🌱",
      min: 0,
    }, DOWNLOAD_TIER_THRESHOLDS
  );
}

export function getUserRecommendationsCurrentTier(totalCount) {
  return localizedTier(
    [...RECOMMENDATION_TIER_THRESHOLDS]
      .reverse()
      .find((t) => totalCount >= t.min) || {
      name: "Apprentice 🫠",
      emoji: "🐤",
      min: 0,
    }, RECOMMENDATION_TIER_THRESHOLDS
  );
}

// ---- confetti singleton (no workers) ----
let _etvdConfetti = null;
let _etvdCanvas = null;

function getConfetti() {
  // ensure canvas
  _etvdCanvas =
    _etvdCanvas && _etvdCanvas.isConnected
      ? _etvdCanvas
      : document.getElementById("etvd-confetti") ||
        Object.assign(document.createElement("canvas"), {
          id: "etvd-confetti",
        });

  if (!_etvdCanvas.isConnected) {
    Object.assign(_etvdCanvas.style, {
      position: "fixed",
      inset: 0,
      width: "100%",
      height: "100%",
      pointerEvents: "none",
      zIndex: 2147483647, // sit on top of everything
    });
    document.documentElement.appendChild(_etvdCanvas);
  }

  // kill any pooled worker from previous libs (defensive)
  try {
    window.confetti?.reset?.();
  } catch {}

  // create instance that NEVER uses a worker
  _etvdConfetti =
    _etvdConfetti ||
    window.confetti?.create(_etvdCanvas, { resize: true, useWorker: false });
  return _etvdConfetti;
}

const CELEBRATION_COOLDOWN_MS = 30_000;
let lastMessageAt = -Infinity;
let lastMessage = null;
let lastConfettiAt = -Infinity;
let rateDonatePopupTimer = null;
let lastAutomaticPopupAt = 0;

export function canShowAutomaticPopup() {
  if (
    !isExtensionEnabledSync() ||
    document.hidden ||
    AppState.ui.isRatePopupOpen ||
    AppState.downloading.isActive ||
    AppState.downloading.isDownloadingAll ||
    document.querySelector(".ettpd-modal-overlay")
  ) return false;
  let lastShown = lastAutomaticPopupAt;
  try {
    lastShown = Math.max(
      lastShown,
      Number(localStorage.getItem(STORAGE_KEYS.LAST_AUTOMATIC_POPUP_AT)) || 0,
    );
  } catch {}
  return !lastShown || Date.now() - lastShown >= 86_400_000;
}

export function claimAutomaticPopup() {
  if (!canShowAutomaticPopup()) return false;
  lastAutomaticPopupAt = Date.now();
  try {
    localStorage.setItem(
      STORAGE_KEYS.LAST_AUTOMATIC_POPUP_AT,
      String(lastAutomaticPopupAt),
    );
  } catch {}
  return true;
}

export function makeOverlay(message) {
  const now = Date.now();
  if (
    !message ||
    !AppState.downloadPreferences.showDownloadMessages ||
    document.hidden ||
    document.querySelector(".ettpd-modal-overlay, .ettpd-celebration-overlay") ||
    now - lastMessageAt < CELEBRATION_COOLDOWN_MS ||
    (message === lastMessage && now - lastMessageAt < 300_000)
  ) return null;
  lastMessageAt = now;
  lastMessage = message;
  const overlay = document.createElement("div");
  overlay.className = "ettpd-celebration-overlay";
  overlay.textContent = message;
  document.body.appendChild(overlay);
  setTimeout(() => overlay.remove(), 4000);
  return overlay;
}

// ---- your API ----
export function showCelebration(type = "tier", message, count = 10) {
  const reducedMotion = window.matchMedia?.(
    "(prefers-reduced-motion: reduce)",
  )?.matches;
  const now = Date.now();
  const conf = AppState.downloadPreferences.disableConfetti || reducedMotion ||
    document.hidden || document.querySelector(".ettpd-modal-overlay") ||
    (type !== "mindblown" && now - lastConfettiAt < CELEBRATION_COOLDOWN_MS)
    ? null
    : getConfetti();
  if (conf) lastConfettiAt = now;

  if (!conf) {
    makeOverlay(
      message || (type === "tier" ? t("levelUnlocked") : null),
    );
    return;
  }

  if (type === "tier") {
    const duration = 5000;
    const animationEnd = Date.now() + duration;
    const defaults = {
      startVelocity: 30,
      spread: 360,
      ticks: 60,
      zIndex: 99999,
    };

    const overlay = makeOverlay(message || t("levelUnlocked"));
    const interval = setInterval(() => {
      const timeLeft = animationEnd - Date.now();
      if (timeLeft <= 0) {
        clearInterval(interval);
        overlay?.remove();
        return;
      }
      const particleBase = Math.min(1000, 10 * count);
      const particleCount = Math.max(
        1,
        Math.round(particleBase * (timeLeft / duration)),
      );

      conf({
        ...defaults,
        particleCount,
        origin: { x: Math.random() * 0.2, y: Math.random() * 0.4 },
      });
      conf({
        ...defaults,
        particleCount,
        origin: { x: 0.8 + Math.random() * 0.2, y: Math.random() * 0.4 },
      });
    }, 250);
  } else if (type === "downloads") {
    const defaults = {
      spread: 360,
      ticks: 50,
      gravity: 0,
      decay: 0.94,
      startVelocity: 30,
      colors: ["#FFE400", "#FFBD00", "#E89400", "#FFCA6C", "#FDFFB8"],
      zIndex: 99999,
    };

    const overlay = makeOverlay(message);
    const shoot = () => {
      conf({
        ...defaults,
        particleCount: Math.min(5 * count, 1000),
        scalar: 1.2,
        shapes: ["star"],
      });
      conf({
        ...defaults,
        particleCount: Math.min(2 * count, 4000),
        scalar: 0.75,
        shapes: ["circle"],
      });
    };

    setTimeout(shoot, 0);
    setTimeout(shoot, 100);
    setTimeout(shoot, 200);
  } else if (type === "mindblown") {
    const duration = 4000;
    const animationEnd = Date.now() + duration;
    const defaults = {
      spread: 720,
      startVelocity: 60,
      ticks: 80,
      gravity: 0.5,
      decay: 0.91,
      scalar: 1.4,
      zIndex: 99999,
      shapes: ["square", "circle", "star"],
      colors: [
        "#00FFF7",
        "#FF61F6",
        "#FFE600",
        "#FF5E3A",
        "#7CFF4C",
        "#00C6FF",
        "#FF94C2",
        "#D5FF00",
      ],
    };

    const interval = setInterval(() => {
      const timeLeft = animationEnd - Date.now();
      if (timeLeft <= 0) {
        clearInterval(interval);
        return;
      }
      conf({
        ...defaults,
        particleCount: 150,
        origin: { x: Math.random(), y: Math.random() * 0.5 },
      });
    }, 150);
  }
}

window.rerender = displayFoundUrls;
export function getRandomDownloadSuccessMessage(mediaType = "file", count = 1) {
  const messages = ["jokeSaved1", "jokeSaved2", "jokeSaved3", "jokeSaved4"];
  return t(messages[Math.floor(Math.random() * messages.length)]);
}

export function showRandomScraperDone() {
  return t("scanFinished");
}

function reviewOperationIsIdle() {
  return !activeAccountBatch && !downloadRecovery.runningFiles && !downloadRecovery.operation &&
    !["initiated", "ongoing", "downloading"].includes(AppState.scrapperDetails?.scrappingStage);
}

export function scheduleReviewPopup() {
  if (rateDonatePopupTimer !== null || !reviewOperationIsIdle() || !canShowAutomaticPopup()) return false;
  if (!AppState.ui.reviewHasConfirmedDownload && !AppState.ui.reviewPendingDownloadIds?.length) return false;
  const reviewStopCount = AppState.ui.reviewStopCount || 0;
  const timer = setTimeout(async () => {
    let retryPending = false;
    try {
      if (!reviewOperationIsIdle() || !canShowAutomaticPopup()) return;
      const ids = AppState.ui.reviewPendingDownloadIds || [];
      if (ids.length) {
        const statuses = await getDownloadStatuses(ids, true);
        if (statuses.some(item => ids.includes(item.id) && item.state === "complete")) AppState.ui.reviewHasConfirmedDownload = true;
        const settled = new Set(statuses.filter(item => ["complete", "interrupted"].includes(item.state)).map(item => item.id));
        AppState.ui.reviewPendingDownloadIds = (AppState.ui.reviewPendingDownloadIds || []).filter(id => !settled.has(id));
        if (!AppState.ui.reviewHasConfirmedDownload) {
          AppState.ui.reviewStatusRetries = (AppState.ui.reviewStatusRetries || 0) + 1;
          retryPending = statuses.some(item => ids.includes(item.id) && item.state === "in_progress") && AppState.ui.reviewStatusRetries < 3;
          return;
        }
      }
      if (AppState.ui.reviewHasConfirmedDownload) recordFirstReviewDownload();
      if (reviewStopCount !== (AppState.ui.reviewStopCount || 0) || !shouldShowRateDonatePopup()) return;
      if (shouldShowRatePopupLegacy()) showRateUsPopUpLegacy();
      else showMorpheusRateUsPage();
    } catch (error) {
      console.warn("[Review] download-confirmation-unavailable", error.message);
    } finally {
      if (rateDonatePopupTimer === timer) {
        rateDonatePopupTimer = null;
        if (retryPending) scheduleReviewPopup();
      }
    }
  }, 10_000);
  rateDonatePopupTimer = timer;
  return true;
}

export function shouldShowRateDonatePopup() {
  if (hasSupportCooldown(AppState.rateDonate.lastDonatedAt, AppState.rateDonate.lastSupportedAt)) return false;
  if (!reviewOperationIsIdle()) return false;
  if (!canShowAutomaticPopup()) return false;
  if (AppState.ui.isRatePopupOpen) return false;
  // If nothing was downloaded this week. The downloader must be broken, no, don't even try suggesting they rate us.
  if (!AppState.ui.reviewHasConfirmedDownload) return false;
  const now = Date.now();
  const { lastRatedAt, lastDonatedAt, lastShownAt, firstDownloadAt, reviewDelayDays } =
    AppState.rateDonate;

  // 2. Skip if rated in the last 90 days
  const ratedCooldownMs = 90 * 24 * 60 * 60 * 1000;
  if (lastRatedAt && now - lastRatedAt < ratedCooldownMs) {
    return false;
  }

  // 3. Skip if donated in the last 90 days
  const donatedCooldownMs = 90 * 24 * 60 * 60 * 1000;
  if (lastDonatedAt && now - lastDonatedAt < donatedCooldownMs) {
    return false;
  }

  if (!firstDownloadAt || !Number.isFinite(reviewDelayDays)) return false;
  const sinceFirstDownload = now - firstDownloadAt;
  if (sinceFirstDownload < reviewDelayDays * DAY_MS) return false;
  if (sinceFirstDownload >= REVIEW_WINDOW_END_DAYS * DAY_MS) return false;

  // Ask at most once per first-download window.
  return !lastShownAt || lastShownAt < firstDownloadAt;
}

const DAY_MS = 86_400_000;
const REVIEW_MIN_DELAY_DAYS = 7;
const REVIEW_MAX_DELAY_DAYS = 90;
const REVIEW_WINDOW_END_DAYS = 180;

function recordFirstReviewDownload() {
  const rateDonate = AppState.rateDonate;
  if (rateDonate.firstDownloadAt && Number.isFinite(rateDonate.reviewDelayDays)) return;
  rateDonate.firstDownloadAt = rateDonate.firstDownloadAt || Date.now();
  // Cube root skews the delay toward the 3-month end.
  rateDonate.reviewDelayDays = REVIEW_MIN_DELAY_DAYS +
    (REVIEW_MAX_DELAY_DAYS - REVIEW_MIN_DELAY_DAYS) * Math.cbrt(Math.random());
  try {
    localStorage.setItem(STORAGE_KEYS.RATE_DONATE_DATA, JSON.stringify(rateDonate));
  } catch {}
}

export async function getTabSpans(timeoutMs = 5000, intervalMs = 100) {
  const start = Date.now();
  const pageInfo = isOnProfileOrCollectionPage();
  if (pageInfo.isPlaylist && pageInfo.playlistName) {
    return {
      videos: null,
      reposts: null,
      liked: null,
      favorites: null,
      collection: pageInfo.playlistName,
    };
  }

  const path = window.location.pathname;

  const isProfile = /^\/@[^/]+\/?$/.test(path);

  let isCurrentUserPageOwner = false;
  let collection = "";

  try {
    const currentUserName = getCurrentPageUsername();
    const scope =
      JSON.parse(window.__UNIVERSAL_DATA_FOR_REHYDRATION__?.innerHTML || "{}")
        .__DEFAULT_SCOPE__ || window.__$UNIVERSAL_DATA$__?.__DEFAULT_SCOPE__;
    const user = scope?.["webapp.app-context"]?.user;

    const loggedInUsername = user ? user.uniqueId : null;
    isCurrentUserPageOwner = currentUserName === loggedInUsername;

    const m = path.match(/\/@[^/]+\/collection\/([^/]+)/);
    if (m) {
      const raw = decodeURIComponent(m[1]);
      collection = raw.replace(/-\d+$/, "");
    }
  } catch (e) {
    console.warn(e);
  }

  // 🚪 Not a profile? Return immediately
  if (!isProfile) {
    return {
      videos: null,
      reposts: null,
      liked: null,
      favorites: null,
      collection,
    };
  }

  const sig = {
    videos: "M11 8",
    reposts: "6.26 6.66",
    liked: "14.23-14.12",
    favorites: "l9.67-5",
    likedPrivateA: "M8.71 10.56",
    likedPrivateB: "L24 36.89",
  };

  const hasAny = (r) =>
    r.videos || r.reposts || r.liked || r.favorites || r.collection;

  const immediateScan = () => {
    const result = {
      videos: null,
      reposts: null,
      liked: null,
      favorites: null,
      collection,
    };

    if (result.collection) {
      return result;
    }

    // svg-path scan
    const tabs = document.querySelectorAll('[role="tab"]');
    tabs.forEach((tab) => {
      const style = window.getComputedStyle(tab);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        tab.getAttribute("aria-disabled") === "true"
      )
        return;

      const span = tab.querySelector("span");
      if (!span) return;

      const d = tab.querySelector("svg path")?.getAttribute("d") || "";
      const e2e = tab.getAttribute("data-e2e");
      if (!result.videos && (e2e === "videos-tab" || d.includes(sig.videos)))
        result.videos = span;
      else if (!result.reposts && (e2e === "repost-tab" || d.includes(sig.reposts)))
        result.reposts = span;
      else if (!result.favorites && (e2e === "favorites-tab" || d.includes(sig.favorites)))
        result.favorites = span;

      // Public liked tab (visible to anyone if account exposes it)
      if (!result.liked && d.includes(sig.liked)) {
        result.liked = span;
      }
      // Private liked tab (only valid if you're the owner)
      if (d.includes(sig.likedPrivateA) || d.includes(sig.likedPrivateB)) {
        result.liked = isCurrentUserPageOwner ? span : null;
      }
    });

    return result;
  };

  // 1) Try immediate
  let first = immediateScan();
  if (hasAny(first) || timeoutMs <= 0) return first;

  // 2) Two frames wait
  await new Promise((r) =>
    requestAnimationFrame(() => requestAnimationFrame(r)),
  );
  first = immediateScan();
  if (hasAny(first)) return first;

  // 3) Observer quick try
  const foundViaObserver = await new Promise((resolve) => {
    let done = false;
    const obs = new MutationObserver(() => {
      const res = immediateScan();
      if (hasAny(res)) {
        done = true;
        obs.disconnect();
        resolve(res);
      }
    });
    if (document.body)
      obs.observe(document.body, { childList: true, subtree: true });
    setTimeout(
      () => {
        if (!done) {
          obs.disconnect();
          resolve(null);
        }
      },
      Math.min(800, timeoutMs),
    );
  });
  if (foundViaObserver) return foundViaObserver;

  // 4) Timed polling
  return new Promise((resolve) => {
    const tick = () => {
      const res = immediateScan();
      if (hasAny(res)) {
        resolve(res);
      } else if (Date.now() - start >= timeoutMs) {
        resolve(res);
      } else {
        setTimeout(tick, intervalMs);
      }
    };
    setTimeout(tick, intervalMs);
  });
}

export function getRenderedPostsMetadata() {
  const isMediaDetailPath = /^\/@[^/]+\/(photo|video)\/[A-Za-z0-9]+$/.test(
    window.location.pathname,
  );

  const getUsernameNear = (el) => {
    const a = el.closest('a[href*="/@"]') || el.querySelector('a[href*="/@"]');
    return a?.getAttribute("href")?.match(/\/@([\w._-]+)/)?.[1] || null;
  };

  const getFiber = (el) => {
    for (const k in el) if (k.startsWith("__reactFiber$")) return el[k];
    return null;
  };

  const collectScopedElements = (selector, roots) => {
    if (!roots.length) {
      return Array.from(document.querySelectorAll(selector));
    }

    const seen = new Set();
    const collected = [];

    roots.forEach((root) => {
      if (!(root instanceof Element)) return;

      if (root.matches(selector) && !seen.has(root)) {
        seen.add(root);
        collected.push(root);
      }

      root.querySelectorAll(selector).forEach((node) => {
        if (!seen.has(node)) {
          seen.add(node);
          collected.push(node);
        }
      });
    });

    return collected;
  };

  const getMediaDetailRoots = () => {
    if (!isMediaDetailPath) {
      return [];
    }

    const viewportHeight =
      window.innerHeight || document.documentElement.clientHeight || 0;
    const currentArticle = getCurrentPlayingArticle();
    const nearbyArticles = Array.from(document.querySelectorAll("article"))
      .filter((article) => {
        if (!(article instanceof HTMLElement)) return false;
        if (
          !article.querySelector(
            'video, picture, div.swiper, [class*="DivPlayerContainer"], [class*="DivStoriesPlayer"], [class*="DivVideoListContainer"]',
          )
        ) {
          return false;
        }

        const rect = article.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          return false;
        }

        return (
          rect.bottom > viewportHeight * -0.25 &&
          rect.top < viewportHeight * 1.25
        );
      })
      .slice(0, 3);

    const roots = [];
    const pushRoot = (root) => {
      if (!(root instanceof Element) || roots.includes(root)) return;
      roots.push(root);
    };

    // Without an article the playing root sits inside its player wrapper, which carries the post ID.
    pushRoot(currentArticle?.closest("[id^='xgwrapper-']") || currentArticle);
    nearbyArticles.forEach(pushRoot);
    return roots;
  };

  const mediaDetailRoots = getMediaDetailRoots();

  // Get regular video containers
  const containers = collectScopedElements(
    '[class*="DivPlayerContainer"]',
    mediaDetailRoots,
  );

  const gridContainers = collectScopedElements(
    '[class*="DivVideoListContainer"]',
    mediaDetailRoots,
  );

  // Get Stories containers (different class pattern)
  const storiesContainers = collectScopedElements(
    '[class*="DivStoriesPlayer"]',
    mediaDetailRoots,
  );

  const pickBestItemFromChildren = (children) => {
    if (!Array.isArray(children)) return null;

    // 1) Strong heuristics: explicitly check the known “good” slots
    const candidates = [];
    [6, 5].forEach((idx) => {
      const c = children[idx];
      if (c?.props?.item) candidates.push(c.props.item);
    });

    // 2) Generic scan: any child.props.item or child.item that looks like media
    for (const c of children) {
      if (c?.props?.item) candidates.push(c.props.item);
      else if (c?.item) candidates.push(c.item);
      else if (c?.props && typeof c.props === "object")
        candidates.push(c.props);
    }

    // Score candidates: prefer objects with AIGCDescription/music/stats etc
    const score = (obj) => {
      if (!obj || typeof obj !== "object") return -1;
      let s = 0;
      if (typeof obj.id === "string" && obj.id.length) s += 10;
      if ("AIGCDescription" in obj) s += 5;
      if ("music" in obj) s += 3;
      if ("stats" in obj || "statsV2" in obj) s += 3;
      if ("video" in obj) s += 2;
      if ("desc" in obj) s += 1;
      return s;
    };

    let best = null,
      bestScore = -1;
    for (const cand of candidates) {
      const sc = score(cand);
      if (sc > bestScore) {
        best = cand;
        bestScore = sc;
      }
    }
    return best;
  };

  const posts = containers
    .map((el) => {
      const fiber = getFiber(el);
      if (!fiber) return null;

      // Try pendingProps first, then memoizedProps
      const propsSources = [fiber?.pendingProps, fiber?.memoizedProps].filter(
        Boolean,
      );

      // Try to extract the rich media object
      let media = null;
      for (const p of propsSources) {
        media = pickBestItemFromChildren(p?.children);
        if (media?.id) break;
      }

      // Last‑ditch fallback: walk shallowly for any object with a string id
      if (!media || !media.id) {
        const tryObj = (o) => (o && typeof o.id === "string" ? o : null);
        for (const p of propsSources) {
          if (tryObj(p)) {
            media = p;
            break;
          }
          if (tryObj(p?.props)) {
            media = p.props;
            break;
          }
          if (tryObj(p?.props?.item)) {
            media = p.props.item;
            break;
          }
        }
      }

      if (!media || typeof media.id !== "string") return null;

      // Username fallback
      if (!media.authorId) {
        const u = getUsernameNear(el);
        if (u) media.authorId = u;
      }
      return media;
    })
    .filter(Boolean);

  // Traverse fiber structure to find item data (Stories have varying paths)
  const findItemInObject = (obj, depth = 0, maxDepth = 10) => {
    if (!obj || typeof obj !== "object" || depth > maxDepth) return null;

    // Check if this object itself looks like an item (has id and media properties)
    if (
      typeof obj.id === "string" &&
      obj.id.length > 5 &&
      (obj.video || obj.imagePost || obj.author || obj.desc !== undefined)
    ) {
      return obj;
    }

    // Check for .item property
    if (
      obj.item &&
      typeof obj.item === "object" &&
      typeof obj.item.id === "string"
    ) {
      return obj.item;
    }

    // Recurse into props
    if (obj.props) {
      const found = findItemInObject(obj.props, depth + 1, maxDepth);
      if (found) return found;
    }

    // Recurse into children (array or single)
    if (Array.isArray(obj.children)) {
      for (const child of obj.children) {
        const found = findItemInObject(child, depth + 1, maxDepth);
        if (found) return found;
      }
    } else if (obj.children && typeof obj.children === "object") {
      const found = findItemInObject(obj.children, depth + 1, maxDepth);
      if (found) return found;
    }

    return null;
  };

  // Extract Stories media by traversing fiber structure
  const storiesPosts = storiesContainers
    .map((el) => {
      const fiber = getFiber(el);
      if (!fiber) return null;

      // Search in pendingProps first, then memoizedProps
      let media = findItemInObject(fiber?.pendingProps);
      if (!media) {
        media = findItemInObject(fiber?.memoizedProps);
      }

      if (media?.id) {
        media.isStory = true;
        if (!media.authorId) {
          const u = getUsernameNear(el);
          if (u) media.authorId = u;
        }
        return media;
      }

      return null;
    })
    .filter(Boolean);

  const gridPosts = gridContainers.flatMap((el) => {
    const mediaItems = findFiberItemsInContainer(el, 500, 18);
    if (!mediaItems.length) return [];

    const username = getUsernameNear(el);
    return mediaItems.map((media) => {
      if (!media.authorId && username) {
        media.authorId = username;
      }
      return media;
    });
  });

  const heldPosts = collectScopedElements(
    '[data-e2e$="-item"], [id^="xgwrapper-"]',
    mediaDetailRoots,
  )
    .map((el) => {
      const id =
        el.id.match(/^xgwrapper-\d+-(\d+)$/)?.[1] ||
        el
          .querySelector('a[href*="/video/"], a[href*="/photo/"]')
          ?.getAttribute("href")
          ?.match(/\/(?:video|photo)\/(\d+)/)?.[1];
      return id ? findHeldFiberItem(el, id) : null;
    })
    .filter(Boolean);

  const mergedPosts = new Map();
  const addPost = (media) => {
    const id = media?.id == null ? "" : String(media.id).trim();
    if (!id) return;

    const existing = mergedPosts.get(id);
    if (!existing || scoreMediaObj(media) > scoreMediaObj(existing)) {
      mergedPosts.set(id, media);
    }
  };

  [...posts, ...gridPosts, ...storiesPosts, ...heldPosts].forEach(addPost);
  return Array.from(mergedPosts.values());
}

export function toTitleCase(str) {
  return str
    .toLowerCase()
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function showAlertModal(message, actionText = t("close"), onAction = null) {
  return new Promise((resolve, _) => {
    const alertDiv = Object.assign(document.createElement("div"), {
      className: "alert",
    });
    replaceElementHtml(alertDiv, message);

    const actionBtn = Object.assign(document.createElement("button"), {
      className: "ettpd-action-btn",
      textContent: actionText,
    });

    const modal = createModal({
      children: [
        alertDiv,
        onAction ? actionBtn : document.createElement("span"),
      ],
      onClose: () => resolve(false), // resolve false if closed without clicking button
    });

    actionBtn.addEventListener("click", () => {
      if (typeof onAction === "function") {
        try {
          onAction();
        } catch (e) {
          console.warn("Action callback failed:", e);
        }
      }
      // Close the modal when action button is clicked
      if (modal && modal.parentNode) {
        modal.remove();
      }
      resolve(true);
    });
  });
}

function showExtensionReloadedModal() {
  updateBatchDownloadProgress({ phase: "waiting", progress: null });
  return new Promise((resolve) => {
    const content = document.createElement("div");
    content.className = "alert";
    const title = document.createElement("h3");
    bindText(title, "errorTitle");
    const description = document.createElement("p");
    bindText(description, "extensionUpdated");
    content.append(title, description);

    const refreshBtn = document.createElement("button");
    refreshBtn.className = "ettpd-modal-button primary";
    bindText(refreshBtn, downloadRecovery.canRefresh() ? "refreshResume" : "refresh");
    const stopBtn = document.createElement("button");
    stopBtn.className = "ettpd-modal-button secondary";
    bindText(stopBtn, "stop");
    const actions = document.createElement("div");
    actions.className = "ettpd-modal-button-group";
    actions.append(refreshBtn, stopBtn);

    const overlay = createModal({ children: [content, actions], onClose: () => resolve(false) });
    refreshBtn.onclick = () => {
      try {
        downloadRecovery.prepareExtensionRefresh(
          AppState.downloading.pausedAll || AppState.scrapperDetails.paused,
        );
      } catch (error) {
        console.warn("[Download] refresh-resume-storage-unavailable", { error: error.message });
      }
      overlay.remove();
      resolve(true);
    };
    stopBtn.onclick = () => {
      overlay.remove();
      resolve(false);
    };
  });
}

function buildBugReport({ error, media }) {
  const id = media?.videoId || media?.id;
  const author = /^[\w.]+$/.test(media?.authorId || "") ? media.authorId : "_";
  // Media links carry signed tokens, so they must not reach a public channel.
  const message = String(error?.message || error || "unknown").replace(/(?:blob:)?https?:\/\/\S+/gi, "[link]");
  return [
    `Easy TikTok Video Downloader ${getExtensionVersion()}`,
    `Browser: ${detectBrowserType()} (${navigator.userAgent})`,
    `Download: ${isBulkDownload() ? "bulk" : "single"}, ${media?.isImage ? "photo" : "video"}`,
    `Error: ${error?.code ? `${error.code}: ` : ""}${message}`,
    ...(id ? [`Post: https://www.tiktok.com/@${author}/${media.isImage ? "photo" : "video"}/${id}`] : []),
  ].join("\n");
}

function showDownloadFailureModal({ filename, url, error = null, media = null }) {
  updateBatchDownloadProgress({ phase: "waiting", progress: null });
  const fileLabel = filename.split("/").pop() || t("unknown");
  const discordUrl = "https://discord.gg/UVEBcbMAqZ";
  const isBlobUrl = typeof url === "string" && /^blob:/i.test(url);
  const canOfferManualSave = typeof url === "string" && !!url && !isBlobUrl;
  const closeResult = AppState.downloading.isDownloadingAll
    ? "stop-batch"
    : "skip-file";

  return new Promise((resolve) => {
    const content = document.createElement("div");
    content.className = "alert";
    const failureTitle = document.createElement("h3");
    bindText(failureTitle, "errorTitle");
    const failureDescription = document.createElement("p");
    bindText(failureDescription, "fileSaveFailed", { name: fileLabel });
    const recoveryHint = document.createElement("p");
    bindText(recoveryHint, downloadRecovery.operation?.refreshCount === 1 ? "recoveryOnce" : "recoveryOptions");
    content.append(failureTitle, failureDescription, recoveryHint);

    const actionsContainer = document.createElement("div");
    actionsContainer.className = "ettpd-modal-button-group";

    let overlay = null;
    let settled = false;
    let checkingRefresh = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (overlay?.parentNode) overlay.remove();
      resolve(result);
    };

    const manualSaveBtn = document.createElement("button");
    manualSaveBtn.className = "ettpd-modal-button ghost";
    bindText(manualSaveBtn, "manualSave");
    manualSaveBtn.onclick = () => {
      window.open(url, "_blank", "noopener,noreferrer");
      finish("manual-save");
    };

    const refreshBtn = document.createElement("button");
    refreshBtn.className = "ettpd-modal-button primary";
    bindText(refreshBtn, "refreshResume");
    const refreshStatus = document.createElement("p");
    refreshStatus.setAttribute("role", "status");
    refreshBtn.onclick = async () => {
      if (checkingRefresh || settled) return;
      checkingRefresh = true;
      refreshBtn.disabled = true;
      bindText(refreshStatus, "checkingSaves");
      try {
        await downloadRecovery.prepareRefresh(
          getDownloadStatuses,
          AppState.downloading.pausedAll || AppState.scrapperDetails.paused,
          () => settled,
        );
        console.warn("[Download] refresh-resume-checkpoint-saved", {
          operationId: downloadRecovery.operation.id,
          refreshCount: downloadRecovery.operation.refreshCount,
        });
        finish("refresh-page");
      } catch (error) {
        bindText(refreshStatus, "recoveryCheckFailed");
        refreshBtn.disabled = false;
      } finally {
        checkingRefresh = false;
      }
    };

    const retryBtn = document.createElement("button");
    retryBtn.className = "ettpd-modal-button primary";
    bindText(retryBtn, "retry");
    retryBtn.onclick = () => finish("retry-file");

    const discordBtn = document.createElement("a");
    discordBtn.className = "ettpd-modal-button discord";
    discordBtn.href = discordUrl;
    discordBtn.target = "_blank";
    discordBtn.rel = "noopener noreferrer";
    bindText(discordBtn, "reportBug");
    bindText(discordBtn, "reportHint", {}, "title");
    const reportStatus = document.createElement("p");
    reportStatus.className = "ettpd-bug-report";
    reportStatus.setAttribute("role", "status");
    discordBtn.onclick = async (event) => {
      event.preventDefault();
      const report = buildBugReport({ error, media });
      if (await copyToClipboard(report)) bindText(reportStatus, "reportCopied");
      else reportStatus.textContent = report;
      window.open(discordUrl, "_blank", "noopener,noreferrer");
    };

    const skipBtn = document.createElement("button");
    skipBtn.className = "ettpd-modal-button secondary";
    bindText(skipBtn, "skipFile");
    skipBtn.onclick = () => finish("skip-file");

    const stopBtn = document.createElement("button");
    stopBtn.className = "ettpd-modal-button danger";
    bindText(stopBtn, "stop");
    stopBtn.onclick = () => finish("stop-batch");

    if (canOfferManualSave) {
      actionsContainer.appendChild(manualSaveBtn);
    }
    actionsContainer.appendChild(retryBtn);
    if (downloadRecovery.canRefresh()) actionsContainer.appendChild(refreshBtn);
    actionsContainer.appendChild(discordBtn);
    actionsContainer.appendChild(skipBtn);
    actionsContainer.appendChild(stopBtn);

    overlay = createModal({
      children: [content, actionsContainer, refreshStatus, reportStatus],
      onClose: () => finish(closeResult),
    });
  });
}

/**
 * Detect the browser type based on user agent and browser-specific properties
 * @returns {string} Browser type: "chrome", "brave", "firefox", "edge", "opera", "safari", or "unknown"
 */
export function detectBrowserType() {
  const ua = navigator.userAgent;

  // Brave has a special property (must check first)
  if (navigator.brave && typeof navigator.brave.isBrave === "function") {
    return "brave";
  }

  // Firefox
  if (ua.includes("Firefox")) return "firefox";

  // Edge (must check before Chrome since Edge includes "Chrome" in UA)
  if (ua.includes("Edg/")) return "edge";

  // Opera (must check before Chrome since Opera includes "Chrome" in UA)
  if (ua.includes("OPR/") || ua.includes("Opera")) return "opera";

  // Chrome (must check after others since many browsers include "Chrome")
  if (ua.includes("Chrome") && !ua.includes("Edg/") && !ua.includes("OPR/")) {
    return "chrome";
  }

  // Safari (must check after Chrome since Safari includes "Chrome" in UA)
  if (ua.includes("Safari") && !ua.includes("Chrome")) return "safari";

  return "unknown";
}

export function showDownloadMessagesNotice() {
  if (AppState.ui.hasSeenDownloadMessagesNotice) return false;

  const markSeen = () => {
    AppState.ui.hasSeenDownloadMessagesNotice = true;
    localStorage.setItem(STORAGE_KEYS.DOWNLOAD_MESSAGES_NOTICE_SEEN, "true");
  };
  const isExistingUser =
    AppState.leaderboard.allTimeDownloadsCount > 0 ||
    AppState.leaderboard.weekDownloadsData?.count > 0 ||
    AppState.recommendationsLeaderboard.allTimeRecommendationsCount > 0 ||
    AppState.currentTierProgress.downloads > 0 ||
    AppState.currentTierProgress.recommendations > 0 ||
    AppState.scrapperDetails.downloadedInBatches > 0;

  if (!isExistingUser) {
    markSeen();
    return false;
  }
  if (!claimAutomaticPopup()) return false;

  const content = document.createElement("div");
  content.style.padding = "20px";
  content.style.boxSizing = "border-box";
  content.style.width = "100%";
  content.style.maxWidth = "500px";

  const title = document.createElement("h3");
  bindText(title, "jokesNotice");
  title.style.margin = "0 0 16px";
  title.style.fontSize = "1.2em";
  const description = document.createElement("p");
  bindText(description, "jokesNoticeHint");
  description.style.lineHeight = "1.6";
  const example = document.createElement("p");
  bindText(example, "jokeSaved1");
  example.style.fontSize = "0.9em";
  example.style.lineHeight = "1.5";
  content.append(title, description, example);

  const createPreference = (labelText, checked) => {
    const label = document.createElement("label");
    label.className = "ettpd-checkbox-container";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = checked;
    const text = document.createElement("span");
    bindText(text, labelText);
    label.append(checkbox, text);
    content.appendChild(label);
    return checkbox;
  };
  const messagesCheckbox = createPreference(
    "funnyMessages",
    AppState.downloadPreferences.showDownloadMessages,
  );
  const confettiCheckbox = createPreference(
    "confetti",
    !AppState.downloadPreferences.disableConfetti,
  );

  const saveButton = document.createElement("button");
  saveButton.className = "ettpd-action-btn";
  bindText(saveButton, "saveApply");
  saveButton.style.marginTop = "20px";
  saveButton.addEventListener("click", () => {
    AppState.downloadPreferences.showDownloadMessages = messagesCheckbox.checked;
    AppState.downloadPreferences.disableConfetti = !confettiCheckbox.checked;
    localStorage.setItem(
      STORAGE_KEYS.SHOW_DOWNLOAD_MESSAGES,
      String(messagesCheckbox.checked),
    );
    localStorage.setItem(
      STORAGE_KEYS.DISABLE_CELEBRATION_CONFETTI,
      String(!confettiCheckbox.checked),
    );
    markSeen();
    modal.remove();
    displayFoundUrls({ forced: true });
  });
  content.appendChild(saveButton);

  const modal = createModal({ children: [content], onClose: markSeen });
  modal.style.boxSizing = "border-box";
  const modalBox = modal.querySelector(".ettpd-modal-box");
  modalBox.style.boxSizing = "border-box";
  modalBox.style.maxWidth = "calc(100vw - 64px)";
  markSeen();
  return true;
}

export function showBrowserCompatibilityAlert() {
  const browserType = detectBrowserType();
  const dismissalKey = browserType === "brave"
    ? `${STORAGE_KEYS.BROWSER_COMPAT_ALERT_DISMISSED}::brave-download-setup-v1`
    : STORAGE_KEYS.BROWSER_COMPAT_ALERT_DISMISSED;

  // Check if already dismissed
  try {
    const dismissed = localStorage.getItem(dismissalKey);
    if (dismissed === "true") {
      return; // User has dismissed this alert
    }
  } catch (e) {
    console.warn("Failed to check browser compat alert dismissal:", e);
  }

  // Only show for non-Chrome browsers
  if (browserType === "chrome") {
    return;
  }
  if (!claimAutomaticPopup()) return;

  // Build message based on browser type
  // Create modal content
  const contentDiv = document.createElement("div");
  contentDiv.style.padding = "20px";
  contentDiv.style.maxWidth = "500px";
  contentDiv.style.boxSizing = "border-box";
  contentDiv.style.width = "100%";

  // Title
  const titleEl = document.createElement("h3");
  bindText(titleEl, "browserSetup");
  titleEl.style.margin = "0 0 16px 0";
  titleEl.style.fontSize = "1.2em";
  titleEl.style.fontWeight = "600";
  contentDiv.appendChild(titleEl);

  // Message
  const messageEl = document.createElement("div");
  bindText(messageEl, browserType === "brave" ? "braveSetup" : "browserCompatibility");
  messageEl.style.lineHeight = "1.6";
  contentDiv.appendChild(messageEl);

  if (browserType === "brave") {
    const settingsAddress = document.createElement("input");
    settingsAddress.type = "text";
    settingsAddress.readOnly = true;
    settingsAddress.value = "brave://settings/downloads";
    bindText(settingsAddress, "openDownloadSettings", {}, "aria-label");
    settingsAddress.style.width = "100%";
    settingsAddress.style.boxSizing = "border-box";
    settingsAddress.addEventListener("click", () => settingsAddress.select());
    contentDiv.appendChild(settingsAddress);
  }

  // Checkbox container
  const checkboxContainer = document.createElement("div");
  checkboxContainer.style.marginTop = "20px";
  checkboxContainer.style.display = "flex";
  checkboxContainer.style.alignItems = "center";
  checkboxContainer.style.gap = "8px";

  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.id = "browser-compat-never-show";
  checkbox.style.cursor = "pointer";

  const checkboxLabel = document.createElement("label");
  checkboxLabel.htmlFor = "browser-compat-never-show";
  bindText(checkboxLabel, "neverShow");
  checkboxLabel.style.cursor = "pointer";
  checkboxLabel.style.userSelect = "none";

  checkboxContainer.appendChild(checkbox);
  checkboxContainer.appendChild(checkboxLabel);
  contentDiv.appendChild(checkboxContainer);

  // Button container
  const buttonContainer = document.createElement("div");
  buttonContainer.style.marginTop = "20px";
  buttonContainer.style.display = "flex";
  buttonContainer.style.justifyContent = "flex-end";
  buttonContainer.style.gap = "10px";
  buttonContainer.style.flexWrap = "wrap";

  if (browserType === "brave") {
    const settingsBtn = document.createElement("button");
    settingsBtn.className = "ettpd-action-btn";
    bindText(settingsBtn, "openDownloadSettings");
    settingsBtn.style.padding = "8px 16px";
    const settingsStatus = document.createElement("p");
    settingsStatus.setAttribute("role", "status");
    contentDiv.appendChild(settingsStatus);

    settingsBtn.addEventListener("click", () => {
      const requestId = uuid();
      settingsBtn.disabled = true;
      settingsStatus.textContent = "";
      const finish = (success) => {
        clearTimeout(timeoutId);
        window.removeEventListener("message", onResponse);
        settingsBtn.disabled = false;
        bindText(settingsStatus, success ? "settingsOpened" : "settingsAddressHint");
      };
      const onResponse = (event) => {
        if (
          event.source === window &&
          event.data?.type === "BRAVE_DOWNLOAD_SETTINGS_RESPONSE" &&
          event.data.id === requestId
        ) {
          finish(event.data.success === true);
        }
      };
      const timeoutId = setTimeout(() => finish(false), 5000);
      window.addEventListener("message", onResponse);
      window.postMessage(
        { type: "BRAVE_DOWNLOAD_SETTINGS_REQUEST", id: requestId },
        window.location.origin,
      );
    });
    buttonContainer.appendChild(settingsBtn);
  }

  const okBtn = document.createElement("button");
  okBtn.className = "ettpd-action-btn";
  bindText(okBtn, "close");
  okBtn.style.padding = "8px 16px";

  okBtn.addEventListener("click", () => {
    // Save dismissal preference if checkbox is checked
    if (checkbox.checked) {
      try {
        localStorage.setItem(dismissalKey, "true");
      } catch (e) {
        console.warn("Failed to save browser compat alert dismissal:", e);
      }
    }

    // Close modal
    const modal = document.getElementById(DOM_IDS.MODAL_CONTAINER);
    if (modal) {
      modal.remove();
    }
  });

  buttonContainer.appendChild(okBtn);
  contentDiv.appendChild(buttonContainer);

  // Create and show modal
  createModal({
    children: [contentDiv],
    onClose: () => {
      // If user closes via X button, don't save preference
    },
  });
}

/**
 * Find a React fiber object attached to a DOM element.
 */
function getReactFiber(el) {
  if (!el) return null;
  for (const k in el) {
    if (k.startsWith("__reactFiber$")) return el[k];
  }
  return null;
}

/**
 * Normalize a children value into an array.
 */
function toArray(children) {
  if (!children) return [];
  return Array.isArray(children) ? children : [children];
}

/**
 * Score object "media-ish-ness" like your pickBestItemFromChildren
 */
function scoreMediaObj(obj) {
  if (!obj || typeof obj !== "object") return -1;
  let s = 0;
  if (typeof obj.id === "string" && obj.id.length) s += 10;
  if ("AIGCDescription" in obj) s += 5;
  if ("music" in obj) s += 3;
  if ("stats" in obj || "statsV2" in obj) s += 3;
  if ("video" in obj) s += 2;
  if ("desc" in obj) s += 1;
  return s;
}

/**
 * Given a "children" array-ish, produce an ordered list of candidates to explore.
 * 1) Prefer slots 6 and 5 if they look promising (your known good paths)
 * 2) Then everything else, sorted by media score
 */
function rankChildren(children) {
  const arr = toArray(children);

  const picks = [];
  [6, 5].forEach((idx) => {
    const c = arr[idx];
    if (c) picks.push({ c, idx, bonus: 100 }); // huge bonus to force priority
  });

  // Add the rest with their score
  arr.forEach((c, idx) => {
    // Skip duplicates if we already queued 6 or 5
    if (idx === 6 || idx === 5) return;
    // Try to score the most "item-ish" view of c
    const maybe = (c && (c.props?.item || c.item || (c.props && c.props))) || c;
    picks.push({ c, idx, bonus: scoreMediaObj(maybe) });
  });

  picks.sort((a, b) => b.bonus - a.bonus);
  return picks.map((p) => ({ node: p.c, idx: p.idx }));
}

/**
 * Extract a list of "child containers" we should traverse from a node-like object.
 * We look at common React places: pendingProps, memoizedProps, props, children, etc.
 */
function enumerateTraversalTargets(node) {
  const targets = [];

  // Most useful containers first
  if (node?.pendingProps)
    targets.push({ obj: node.pendingProps, path: ".pendingProps" });
  if (node?.memoizedProps)
    targets.push({ obj: node.memoizedProps, path: ".memoizedProps" });
  if (node?.props) targets.push({ obj: node.props, path: ".props" });
  if (node?.children) targets.push({ obj: node.children, path: ".children" });

  // Also consider node directly (some fibers stash data at top-level)
  targets.push({ obj: node, path: "" });

  return targets;
}

/**
 * Try to read an item and its id from a container-like object
 */
function extractItemCandidate(obj) {
  if (!obj || typeof obj !== "object") return null;
  return obj.props?.item || obj.item || null;
}

/**
 * Get children array and how to display path fragments
 */
function getChildrenAndPath(obj) {
  if (!obj || typeof obj !== "object") return { children: [], basePath: "" };

  let children =
    obj.props?.children ?? obj.children ?? obj.pendingProps?.children ?? null;

  // Also treat the object itself as a child container if it looks "component-like"
  if (!children && obj.props) children = obj.props.children ?? null;

  return { children: toArray(children), basePath: "" };
}

/**
 * Depth-first limited traversal for a matching props.item (by id)
 * Returns { item, path } or null
 */
function searchFiberForItem(fiber, itemId, maxVisits = 20) {
  if (!fiber) return null;

  // Stack of { node, path }
  const stack = [];
  let visits = 0;

  // Seed with fiber containers likely to hold children/props
  enumerateTraversalTargets(fiber).forEach(({ obj, path }) => {
    if (obj) stack.push({ node: obj, path });
  });

  while (stack.length && visits < maxVisits) {
    const { node, path } = stack.pop();
    visits++;

    // Direct item on this node?
    const directItem = extractItemCandidate(node);
    if (directItem?.id === itemId) {
      return { item: directItem, path: `${path}.props.item` };
    }

    // If node.props.item exists but id doesn't match, still consider it as a candidate
    // but keep traversing children to find the exact id
    // Rank children using the "good slots" + media score
    const { children } = getChildrenAndPath(node);
    const ranked = rankChildren(children);

    for (const { node: child, idx } of ranked) {
      if (!child || typeof child !== "object") continue;

      // Fast path: if this child directly has a useful item, check it first
      const quick = extractItemCandidate(child);
      if (quick?.id === itemId) {
        return { item: quick, path: `${path}.children[${idx}].props.item` };
      }

      // Otherwise, push deeper traversal targets for this child
      enumerateTraversalTargets(child).forEach(({ obj, path: p2 }) => {
        if (obj)
          stack.push({ node: obj, path: `${path}.children[${idx}]${p2}` });
      });
    }
  }

  return null;
}

// TikTok keeps a card's post in an ancestor's `item` prop or in a hook ref ({ current: { value } }).
function findHeldFiberItem(startEl, itemId, maxDepth = 80) {
  const id = String(itemId || "");
  if (!id) return null;
  // Players also hold a trimmed copy of the post without any source, so keep looking past it.
  let trimmed = null;
  const matches = (item) => {
    if (!item || typeof item !== "object" || String(item.id) !== id || !(item.video || item.imagePost)) return false;
    if (item.imagePost || item.video.playAddr || item.video.bitrateInfo?.length) return true;
    trimmed ||= item;
    return false;
  };

  let fiber = getReactFiber(startEl);
  for (let depth = 0; fiber && depth < maxDepth; depth += 1, fiber = fiber.return) {
    if (matches(fiber.memoizedProps?.item)) return fiber.memoizedProps.item;
    let hook = fiber.memoizedState;
    for (let index = 0; hook && typeof hook === "object" && "next" in hook && index < 200; index += 1, hook = hook.next) {
      const value = hook.memoizedState?.current?.value;
      if (matches(value)) return value;
    }
  }
  return trimmed;
}

/**
 * Main entry:
 * 1) Search downward from the element's fiber
 * 2) If not found, walk upward (fiber.return or DOM parent) and retry, still bounded by maxVisits
 */
export function findFiberItemById(startEl, itemId, maxVisits = 20) {
  const held = findHeldFiberItem(startEl, itemId);
  if (held) return { item: held, path: "held" };

  let el = startEl;
  let fiber = getReactFiber(el);

  // Try descending from the starting element
  let found = searchFiberForItem(fiber, itemId, maxVisits);
  if (found) return found;

  // Fallback upward: climb fiber.return chain first (cheap), then DOM parents
  let guard = 0;
  while (guard++ < 5) {
    // 1) climb fiber.return if available
    if (fiber?.return) {
      fiber = fiber.return;
      found = searchFiberForItem(fiber, itemId, maxVisits);
      if (found) return found;
      continue;
    }

    // 2) climb the DOM and switch to that element's fiber
    el = el?.parentElement || null;
    if (!el) break;
    fiber = getReactFiber(el);
    if (!fiber) continue;

    found = searchFiberForItem(fiber, itemId, maxVisits);
    if (found) return found;
  }

  return null;
}

function looksLikeFiberMediaItem(obj) {
  if (!obj || typeof obj !== "object") return false;

  const rawId = obj.id ?? obj.aweme_id ?? obj.video?.id;
  const id = rawId == null ? "" : String(rawId).trim();
  if (!id || id.length < 6) return false;

  return Boolean(
    obj.video ||
    obj.imagePost ||
    obj.author ||
    obj.authorId ||
    obj.music ||
    obj.stats ||
    obj.statsV2 ||
    obj.textExtra ||
    obj.desc !== undefined ||
    obj.createTime,
  );
}

function extractFiberMediaCandidate(obj) {
  if (!obj || typeof obj !== "object") return null;

  const directCandidates = [
    obj,
    obj.item,
    obj.props?.item,
    obj.aweme,
    obj.props?.aweme,
    obj.itemStruct,
    obj.props?.itemStruct,
    obj.videoData,
    obj.props?.videoData,
  ];

  for (const candidate of directCandidates) {
    if (looksLikeFiberMediaItem(candidate)) {
      return candidate;
    }
  }

  return null;
}

function pushFiberTraversalNode(stack, node, path, depth, maxDepth) {
  if (!node || typeof node !== "object" || depth > maxDepth) return;
  stack.push({ node, path, depth });
}

export function findFiberItemsInContainer(
  startEl,
  maxVisits = 250,
  maxDepth = 16,
) {
  const rootFiber = getReactFiber(startEl);
  if (!rootFiber) return [];

  const foundItems = new Map();
  const visited = new Set();
  const stack = [{ node: rootFiber, path: "fiber", depth: 0 }];
  let visits = 0;

  while (stack.length && visits < maxVisits) {
    const current = stack.pop();
    const { node, path, depth } = current;

    if (!node || typeof node !== "object" || depth > maxDepth) {
      continue;
    }

    if (visited.has(node)) {
      continue;
    }
    visited.add(node);
    visits += 1;

    const candidate = extractFiberMediaCandidate(node);
    if (candidate) {
      const rawId = candidate.id ?? candidate.aweme_id ?? candidate.video?.id;
      const id = rawId == null ? "" : String(rawId).trim();
      if (id && !foundItems.has(id)) {
        foundItems.set(id, candidate);
      }
    }

    if (Array.isArray(node)) {
      const rankedChildren = rankChildren(node);
      for (let i = rankedChildren.length - 1; i >= 0; i--) {
        const child = rankedChildren[i]?.node;
        pushFiberTraversalNode(
          stack,
          child,
          `${path}[${rankedChildren[i]?.idx ?? i}]`,
          depth + 1,
          maxDepth,
        );
      }
      continue;
    }

    const traversalTargets = [
      ["child", node.child],
      ["sibling", node.sibling],
      ["alternate", node.alternate],
      ["pendingProps", node.pendingProps],
      ["memoizedProps", node.memoizedProps],
      ["memoizedState", node.memoizedState],
      ["props", node.props],
      ["children", node.children],
      ["item", node.item],
      ["items", node.items],
      ["itemList", node.itemList],
      ["list", node.list],
      ["data", node.data],
      ["edges", node.edges],
    ];

    for (const [key, nextNode] of traversalTargets) {
      if (Array.isArray(nextNode)) {
        const rankedChildren = rankChildren(nextNode);
        for (let i = rankedChildren.length - 1; i >= 0; i--) {
          const child = rankedChildren[i]?.node;
          pushFiberTraversalNode(
            stack,
            child,
            `${path}.${key}[${rankedChildren[i]?.idx ?? i}]`,
            depth + 1,
            maxDepth,
          );
        }
        continue;
      }

      pushFiberTraversalNode(
        stack,
        nextNode,
        `${path}.${key}`,
        depth + 1,
        maxDepth,
      );
    }
  }

  return Array.from(foundItems.values());
}

if (typeof window !== "undefined") {
  window.ettpd__findFiberItemsInContainer = findFiberItemsInContainer;
}

// Extract a TikTok video id from many common DOM shapes
function extractIdFromEl(el) {
  if (!el) return null;

  // 1) xgwrapper-* pattern
  const idAttr = el.getAttribute?.("id") || "";
  let m = idAttr.match(/xgwrapper-\d+-(\d+)/);
  if (m) return m[1];

  // 2) anchor href like /video/7531841678139755832
  const a = el.tagName === "A" ? el : el.querySelector?.("a[href*='/video/']");
  const href = a?.getAttribute?.("href") || "";
  m = href.match(/\/video\/(\d{10,})/);
  if (m) return m[1];

  // 3) data attributes occasionally stash ids
  const ds = el.dataset || {};
  for (const v of Object.values(ds)) {
    if (typeof v === "string") {
      m = v.match?.(/(\d{10,})/);
      if (m) return m[1];
    }
  }
  return null;
}

/**
 * Given an <article>, find the closest video id nearby.
 * Strategy:
 *  - Check the article subtree
 *  - Check siblings (± up to N)
 *  - Check ancestor containers and their nearby children
 * Hard cap on DOM probes to avoid burning CPU
 */
function getNearById(article, maxSiblingRadius = 4, maxVisits = 50) {
  if (!article) return null;
  let visits = 0;

  const tryEl = (el) => {
    if (!el || visits++ >= maxVisits) return null;
    return extractIdFromEl(el);
  };

  // 1) Inside the article
  const insideId =
    tryEl(article) ||
    tryEl(article.querySelector?.('[id^="xgwrapper-"]')) ||
    (() => {
      // Quick scan for any hint inside the article
      const hits = article.querySelectorAll?.(
        '[id^="xgwrapper-"], a[href*="/video/"], [data-e2e*="video"], [data-video-id]',
      );
      for (const h of hits) {
        const id = tryEl(h);
        if (id) return id;
      }
      return null;
    })();
  if (insideId) return insideId;

  // 2) Check siblings around the article
  const parent = article.parentElement;
  if (parent) {
    const kids = Array.from(parent.children);
    const idx = kids.indexOf(article);
    for (let r = 1; r <= maxSiblingRadius; r++) {
      const left = kids[idx - r];
      const right = kids[idx + r];
      const idL =
        tryEl(left) ||
        (left?.querySelector &&
          tryEl(left.querySelector('[id^="xgwrapper-"]'))) ||
        null;
      if (idL) return idL;

      const idR =
        tryEl(right) ||
        (right?.querySelector &&
          tryEl(right.querySelector('[id^="xgwrapper-"]'))) ||
        null;
      if (idR) return idR;
    }
  }

  // 3) Walk up a few ancestors; in each, scan for nearby xgwrapper containers
  let anc = article.parentElement;
  let hops = 0;
  while (anc && hops++ < 4 && visits < maxVisits) {
    const idHere =
      tryEl(anc) ||
      (() => {
        const wrappers = anc.querySelectorAll?.('[id^="xgwrapper-"]');
        for (const w of wrappers) {
          const id = tryEl(w);
          if (id) return id;
        }
        return null;
      })();
    if (idHere) return idHere;
    anc = anc.parentElement;
  }

  // 4) Last-ditch: scan a small neighborhood around the article in the document
  const nearby = document.querySelectorAll?.('[id^="xgwrapper-"]');
  let closest = null;
  let closestDist = Infinity;

  // Compute a simple vertical distance to the article
  const artRect = article.getBoundingClientRect?.();
  for (const el of nearby || []) {
    if (visits++ >= maxVisits) break;
    const id = extractIdFromEl(el);
    if (!id) continue;
    const r = el.getBoundingClientRect?.();
    if (!r || !artRect) continue;
    const dist = Math.abs(
      (r.top + r.bottom) / 2 - (artRect.top + artRect.bottom) / 2,
    );
    if (dist < closestDist) {
      closestDist = dist;
      closest = id;
    }
  }
  return closest || null;
}

// Convenience: get current playing article and resolve nearest id
export function getClosestPlayingVideoId() {
  const pathId = window.location.pathname.match(/\/@[^/]+\/(?:video|photo)\/(\d+)(?:\/|$)/)?.[1];
  if (pathId) return pathId;
  const article = getCurrentPlayingArticle();
  if (!article) return null;
  return getNearById(article);
}

export function shouldShowRatePopupLegacy() {
  if (!shouldShowRateDonatePopup()) return false;
  const { lastRatedAt, lastShownAt } = AppState.rateDonate;
  const { leaderboard } = AppState;

  const daysSinceRated = getDaysSince(lastRatedAt);
  const daysSinceShown = getDaysSince(lastShownAt);

  // hard cooldown on last shown: every ~3 months max
  if (daysSinceShown < 90) return false;

  // only enforce 90-day "since rated" if they have *ever* rated
  if (Number.isFinite(daysSinceRated) && daysSinceRated < 90) return false;

  // milestone vibes: big week or nice round lifetime totals
  const lifetime = leaderboard.allTimeDownloadsCount || 0;
  const weekly = leaderboard.weekDownloadsData?.count || 0;

  const lifetimeMilestones = [25, 50, 100, 200, 500, 1000, 2500, 5000];
  const hitLifetime = lifetimeMilestones.includes(lifetime);
  const hitWeekly = weekly >= 25 && weekly % 25 === 0; // gentle cadence

  if (!(hitLifetime || hitWeekly)) return false;

  // rarity: deterministic-ish ~20% per calendar week to avoid streaky RNG
  const weekId =
    leaderboard.weekDownloadsData?.weekId ||
    new Date().toISOString().slice(0, 10);
  const seed = `${weekId}:${lifetime}:${weekly}`;
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  const rarity = (h % 100) / 100;

  return rarity < 0.2;
}

function getDaysSince(tsMs) {
  if (!tsMs) return Infinity;
  const now = Date.now();
  if (tsMs > now) return 0; // future-safe
  return (now - tsMs) / 86400000;
}

// 🧰 2) Tiny util: replace {{tokens}} via regex targeting
export function renderHypeTemplate(template, vars = {}) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    const val = vars[key];
    return val == null ? "" : String(val);
  });
}

// 🎲 3) Helper to pick a random template
function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

// ✅ 4) Public APIs you asked for
export function getTierHypeMessageRecommendations({ emoji, name, min }) {
  return `${emoji} ${t("levelUnlocked")} ${t("itemsCount", { count: min })}`;
}

export function getTierHypeMessageDownloads({ emoji, name, min }) {
  return `${emoji} ${t("levelUnlocked")} ${t("savedCount", { count: min })}`;
}

// share.js
// Simple Share button + modal (no inline styles; icons via CSS classes)

// ---- public API -------------------------------------------------------------

export function showShareOptions(options = {}) {
  const data = {
    url: "https://chromewebstore.google.com/detail/fclobfmgolhdcfcmpbjahiiifilhamcg?utm_source=tiktok-ext",
    title: "Easy TikTok Video Downloader",
    text: t("shareText"),
  };

  const contentWrapper = document.createElement("div");
  contentWrapper.className = "ettpd-share-content";

  const heading = document.createElement("div");
  heading.className = "ettpd-share-heading";
  bindText(heading, "share");
  contentWrapper.appendChild(heading);

  const list = document.createElement("ul");
  list.className = "ettpd-share-list";
  contentWrapper.appendChild(list);

  getShareTargets(data, options.platforms).forEach((target) => {
    const li = document.createElement("li");

    const a = document.createElement("a");
    a.className = "ettpd-share-item";
    a.href = target.href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    bindText(a, "shareOn", { platform: target.label }, "aria-label");

    const icon = document.createElement("span");
    // IMPORTANT: icon image comes from CSS (no JS blob here)
    icon.className = `ettpd-share-icon icon-${target.key}`;

    const text = document.createElement("span");
    text.className = "ettpd-share-text";
    bindText(text, "shareOn", { platform: target.label });

    a.appendChild(icon);
    a.appendChild(text);
    li.appendChild(a);
    list.appendChild(li);
  });

  // Actions
  const actionBtnContainer = document.createElement("div");
  actionBtnContainer.className = "ettpd-share-actions";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "ettpd-share-action ettpd-tab-btn";
  bindText(copyBtn, "copyLink");
  copyBtn.addEventListener("click", async () => {
    await copyToClipboard(data.url);
    bindText(copyBtn, "copied");
    setTimeout(() => bindText(copyBtn, "copyLink"), 1200);
  });
  actionBtnContainer.appendChild(copyBtn);

  if (navigator.share) {
    const systemBtn = document.createElement("button");
    systemBtn.type = "button";
    systemBtn.className = "ettpd-share-action ettpd-tab-btn";
    bindText(systemBtn, "systemShare");
    systemBtn.addEventListener("click", async () => {
      try {
        await navigator.share({
          url: data.url,
          title: data.title,
          text: data.text,
        });
      } catch {
        /* canceled */
      }
    });
    actionBtnContainer.appendChild(systemBtn);
  }

  createModal({
    children: [contentWrapper, actionBtnContainer],
    onClose: () => {},
  });
}

// You can control order with `platforms` option (array of keys). Defaults below.
function getShareTargets({ url, title, text, mediaUrl }, platforms) {
  const e = encodeURIComponent;
  const msg = text || title || "";
  const mailBody = `${msg ? e(msg) + "%0A%0A" : ""}${e(url)}`;

  const map = {
    telegram: {
      key: "telegram",
      label: "Telegram",
      href: `https://t.me/share/url?url=${e(url)}&text=${e(msg || title)}`,
    },

    linkedin: {
      key: "linkedin",
      label: "LinkedIn",
      href: `https://www.linkedin.com/sharing/share-offsite/?url=${e(url)}`,
    },
    reddit: {
      key: "reddit",
      label: "Reddit",
      href: `https://www.reddit.com/submit?url=${e(url)}&title=${e(title)}`,
    },
    pinterest: {
      key: "pinterest",
      label: "Pinterest",
      href: `https://www.pinterest.com/pin/create/button/?url=${e(url)}${
        mediaUrl ? `&media=${e(mediaUrl)}` : ""
      }&description=${e(msg || title)}`,
    },
    line: {
      key: "line",
      label: "Line",
      href: `https://social-plugins.line.me/lineit/share?url=${e(url)}`,
    },
    email: {
      key: "email",
      label: "Email",
      href: `mailto:?subject=${e(title)}&body=${mailBody}`,
    },
    whatsapp: {
      key: "whatsapp",
      label: "WhatsApp",
      href: `https://api.whatsapp.com/send?text=${e(
        msg ? msg + " " + url : url,
      )}`,
    },
    facebook: {
      key: "facebook",
      label: "Facebook",
      href: `https://www.facebook.com/sharer/sharer.php?u=${e(url)}`,
    },
    x: {
      key: "x",
      label: "X",
      href: `https://twitter.com/intent/tweet?url=${e(url)}&text=${e(
        msg || title,
      )}`,
    },
    messenger: {
      key: "messenger",
      label: "Messenger",
      href: `https://www.facebook.com/dialog/send?link=${e(
        url,
      )}&redirect_uri=${e(url)}`,
    },
  };

  const defaultOrder = [
    "telegram",
    "linkedin",
    "reddit",
    "pinterest",
    "line",
    "email",
  ];
  const order =
    Array.isArray(platforms) && platforms.length ? platforms : defaultOrder;

  return order.filter((k) => map[k]).map((k) => map[k]);
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const copied = document.execCommand("copy");
    ta.remove();
    return copied;
  }
}
