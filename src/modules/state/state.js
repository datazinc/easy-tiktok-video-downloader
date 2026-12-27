// state.js
import {
  DEFAULT_BULK_PATH_TEMPLATE,
  FILE_STORAGE_LOCATION_TEMPLATE_PRESETS,
  STORAGE_KEYS,
} from "./constants.js";

function safeParseJSON(jsonValue, fallback = {}) {
  if (jsonValue == null) return fallback;
  try {
    const parsed = JSON.parse(jsonValue);
    return parsed == null ? fallback : parsed;
  } catch (e) {
    console.warn("Failed to parse JSON from localStorage:", jsonValue, e);
    return fallback;
  }
}

function normalizeTs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null; // never happened
  return n < 1e12 ? n * 1000 : n; // seconds → ms
}

function safeParseRateDonateDates(jsonValue, fallback = {}) {
  const parsed = safeParseJSON(jsonValue, fallback);
  return {
    lastDonatedAt: normalizeTs(parsed.lastDonatedAt),
    lastSupportedAt: normalizeTs(parsed.lastSupportedAt) || normalizeTs(getStringOrNull(STORAGE_KEYS.LAST_SUPPORTED_AT)),
    lastRatedAt: normalizeTs(parsed.lastRatedAt),
    lastShownAt: normalizeTs(parsed.lastShownAt),
    shownCount: Number.isFinite(parsed.shownCount) ? parsed.shownCount : 0,
    firstDownloadAt: normalizeTs(parsed.firstDownloadAt),
    reviewDelayDays: Number.isFinite(parsed.reviewDelayDays) ? parsed.reviewDelayDays : null,
  };
}

/** Only a fresh install starts with bulk folders; existing users keep saving where they already do. */
function readBulkPathTemplate() {
  const stored = localStorage.getItem(STORAGE_KEYS.SELECTED_BULK_PATH_TEMPLATE);
  if (stored !== null) return safeParseJSON(stored, null);
  // The content script writes EXTENSION_ENABLED before this runs, even on a fresh install.
  const hasUsedExtension = Object.keys(localStorage).some((key) =>
    key.startsWith("tik.tok::") && key !== STORAGE_KEYS.EXTENSION_ENABLED);
  const template = hasUsedExtension ? null : DEFAULT_BULK_PATH_TEMPLATE;
  localStorage.setItem(STORAGE_KEYS.SELECTED_BULK_PATH_TEMPLATE, JSON.stringify(template));
  return template;
}

function safeParseScrapperDetails(jsonValue, fallback = {}) {
  const parsed = safeParseJSON(jsonValue, fallback);

  const fixDate = (val) => {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  };

  return {
    locked: false,
    // "initiated" "ongoing" "downloading" "complete". Only accept initiated as the only valid default.
    // Otherwise partial states are reloaded (incomplete states, like: ongoing)
    scrappingStage:
      parsed.scrappingStage != "initiated"
        ? "completed"
        : parsed.scrappingStage,

    paused: typeof parsed.paused === "boolean" ? parsed.paused : false,
    skipDownloaded:
      typeof parsed.skipDownloaded === "boolean"
        ? parsed.skipDownloaded
        : false,
    startedAt: fixDate(parsed.startedAt),
    lastSuccessfullScrollAt: fixDate(parsed.lastSuccessfullScrollAt),
    selectedTab:
      parsed.scrappingStage == "initiated" ? parsed.selectedTab : null,
    selectedCollectionName:
      parsed.scrappingStage == "initiated"
        ? parsed.selectedCollectionName
        : null,
    // Track original path/username to detect navigation away
    originalPath:
      parsed.scrappingStage == "initiated" ? parsed.originalPath : null,
    originalUsername:
      parsed.scrappingStage == "initiated" ? parsed.originalUsername : null,
    originalCollectionName:
      parsed.scrappingStage == "initiated"
        ? parsed.originalCollectionName
        : null,
    scrappedPostsCount:
      typeof parsed.scrappedPostsCount === "number"
        ? parsed.scrappedPostsCount
        : 0,
    // Batch download tracking
    downloadedInBatches:
      typeof parsed.downloadedInBatches === "number"
        ? parsed.downloadedInBatches
        : 0,
    currentBatch:
      typeof parsed.currentBatch === "number" ? parsed.currentBatch : 0,
    // Reset isAutoBatchDownloading on page reload - it should start fresh
    isAutoBatchDownloading: false,
  };
}

function getBooleanFromStorage(key, fallback = false) {
  try {
    return localStorage.getItem(key) === "true";
  } catch (e) {
    console.warn(`Failed to read boolean from localStorage for key ${key}:`, e);
    return fallback;
  }
}

function getStringOrNull(key) {
  try {
    const result = localStorage.getItem(key);
    return result == "null" ? null : result;
  } catch (e) {
    console.warn(`Failed to read string from localStorage for key ${key}:`, e);
    return null;
  }
}

function getBooleanOrNull(key, fallback = null) {
  try {
    const value = localStorage.getItem(key);
    if (value === null) return fallback;
    if (value === "true") return true;
    if (value === "false") return false;
    return fallback; // invalid value, return fallback
  } catch (e) {
    console.warn(
      `Failed to read boolean/null from localStorage for key ${key}:`,
      e,
    );
    return fallback;
  }
}

const AppState = {
  debug: {
    active: true,
  },
  isLoggedIn: false,
  allDirectLinks: [],
  allItemsEverSeen: {},
  displayedState: {
    itemsHash: "",
    path: "",
  },
  filters: {
    likedVideos: false,
    favoriteVideos: false,
    state: "INIT",
  },
  downloadedURLs: [],
  sessionHasConfirmedDownloads: false,
  currentTierProgress: safeParseJSON(
    localStorage.getItem(STORAGE_KEYS.CURRENT_TIER_PROGRESS),
    { downloads: 0, recommendations: 0 },
  ),
  leaderboard: {
    newlyConfirmedMedia: [],
    currentlyUpdating: false,
    lastUpdateHash: "",
    allTimeDownloadsCount: Number(
      getStringOrNull(STORAGE_KEYS.DOWNLOADS_ALL_TIME_COUNT) || 0,
    ),
    weekDownloadsData: safeParseJSON(
      localStorage.getItem(STORAGE_KEYS.DOWNLOADS_WEEKLY_DATA),
      {
        count: 0,
        weekId: "missing",
      },
    ),
  },
  recommendationsLeaderboard: {
    newlyRecommendedUrls: [],
    currentlyUpdating: false,
    lastUpdateHash: "",
    allTimeRecommendationsCount: Number(
      localStorage.getItem(STORAGE_KEYS.RECOMMENDATIONS_ALL_TIME_COUNT) || 0,
    ),
    weekRecommendationsData: safeParseJSON(
      localStorage.getItem(STORAGE_KEYS.RECOMMENDATIONS_WEEKLY_DATA),
      { count: 0, weekId: "missing" },
    ),
  },
  playlist: {
    currentId: null,
    currentName: "",
    requestUrl: "",
    itemIds: [],
    lastHydratedAt: 0,
    lastPrimedAt: 0,
    lastRequestSeenAt: 0,
    isHydrating: false,
  },
  likedVideos: {},
  downloading: {
    isActive: false,
    isDownloadingAll: false,
    pausedAll: false,
    batchType: null,
    activeBatchUrls: [],
    batchProgress: null,
  },
  ui: {
    downloaderPositionType:
      getStringOrNull(STORAGE_KEYS.DOWNLOADER_POSITION_TYPE) == "custom" &&
      getStringOrNull(STORAGE_KEYS.DOWNLOADER_CUSTOM_POSITION)
        ? "custom"
        : ["top-left", "top-right", "bottom-left", "bottom-right"].includes(getStringOrNull(STORAGE_KEYS.DOWNLOADER_POSITION_TYPE))
          ? getStringOrNull(STORAGE_KEYS.DOWNLOADER_POSITION_TYPE)
          : "bottom-right",
    live_ETTPD_CUSTOM_POS: getStringOrNull(
      STORAGE_KEYS.DOWNLOADER_CUSTOM_POSITION,
    ),
    isPreferenceBoxOpen: false,
    isScrapperBoxOpen: false,
    isDownloaderClosed: getBooleanFromStorage(
      STORAGE_KEYS.IS_DOWNLOADER_CLOSED,
    ),
    isRatePopupOpen: false,
    isDragging: false,
    hasSeenShowButtonHint: getBooleanFromStorage(
      STORAGE_KEYS.SHOW_BUTTON_HINT_SEEN,
    ),
    hasSeenFilePathHint: getBooleanFromStorage(
      STORAGE_KEYS.FILE_PATH_HINT_SEEN,
    ),
    hasDismissedExperimentalHdBanner: getBooleanFromStorage(
      STORAGE_KEYS.EXPERIMENTAL_HD_BANNER_DISMISSED,
    ),
    hasSeenDownloadMessagesNotice: getBooleanFromStorage(
      STORAGE_KEYS.DOWNLOAD_MESSAGES_NOTICE_SEEN,
    ),
    themeMode: getStringOrNull(STORAGE_KEYS.THEME_MODE) || "system",
    autoSwipeConfigurations: {
      nextClickTimeout: null,
      countdownInterval: null,
      remainingTime: 0,
    },
  },
  downloadPreferences: {
    skipFailedDownloads: false,
    skipAds: true,
    autoScrollMode: "off",
    autoScrollModePrev: "",
    includeCSV: false,
    fullPathTemplate: safeParseJSON(
      localStorage.getItem(STORAGE_KEYS.SELECTED_FULL_PATH_TEMPLATE),
      FILE_STORAGE_LOCATION_TEMPLATE_PRESETS.find((it) => it.isDefault),
    ),
    // null = bulk downloads use fullPathTemplate too
    bulkPathTemplate: readBulkPathTemplate(),
    showFolderPicker: getBooleanFromStorage(STORAGE_KEYS.SHOW_FOLDER_PICKER),
    disableConfetti: getBooleanFromStorage(
      STORAGE_KEYS.DISABLE_CELEBRATION_CONFETTI,
    ),
    showDownloadMessages: getBooleanFromStorage(
      STORAGE_KEYS.SHOW_DOWNLOAD_MESSAGES,
    ),
    useNativeDownload: getBooleanOrNull(STORAGE_KEYS.USE_NATIVE_DOWNLOAD, null),
    experimentalHd: getBooleanOrNull(STORAGE_KEYS.EXPERIMENTAL_HD, true),
    // null = auto (use native for Brave), true = always native, false = always chrome.downloads
  },
  rateDonate: safeParseRateDonateDates(
    localStorage.getItem(STORAGE_KEYS.RATE_DONATE_DATA),
    {
      lastDonatedAt: null,
      lastRatedAt: null,
      lastShownAt: null,
      shownCount: 0,
    },
  ),
  scrapperDetails: safeParseScrapperDetails(
    localStorage.getItem(STORAGE_KEYS.SCRAPPER_DETAILS),
    {
      locked: false,
      paused: null,
      lastSuccessfullScrollAt: null,
      startedAt: null,
      selectedTab: null,
      selectedCollectionName: null,
      scrappingStage: null,
      scrappedPostsCount: null,
      downloadedInBatches: 0,
      currentBatch: 0,
      isAutoBatchDownloading: false,
      skipDownloaded: false,
    },
  ),
};

try {
  window.AppStateETTVD = AppState; // Expose AppState globally for debugging
  if (AppState.debug.active)
    console.log("ettvdebugger: AppState initialized", AppState);
} catch (error) {}

export function resetAppStateToDefaults() {
  // Reset localStorage-dependent values
  localStorage.removeItem(STORAGE_KEYS.DOWNLOADER_POSITION_TYPE);
  localStorage.removeItem(STORAGE_KEYS.DOWNLOADER_CUSTOM_POSITION);
  localStorage.removeItem(STORAGE_KEYS.SHOW_BUTTON_POSITION);
  localStorage.removeItem(STORAGE_KEYS.IS_DOWNLOADER_CLOSED);
  localStorage.removeItem(STORAGE_KEYS.SELECTED_FULL_PATH_TEMPLATE);
  localStorage.removeItem(STORAGE_KEYS.FULL_PATH_TEMPLATES);
  localStorage.removeItem(STORAGE_KEYS.SHOW_FOLDER_PICKER);
  localStorage.removeItem(STORAGE_KEYS.THEME_MODE);
  localStorage.removeItem(STORAGE_KEYS.FILE_PATH_HINT_SEEN);
  localStorage.removeItem(STORAGE_KEYS.EXPERIMENTAL_HD);
  localStorage.removeItem(STORAGE_KEYS.EXPERIMENTAL_HD_BANNER_DISMISSED);

  // Reset AppState
  AppState.debug.active = false;
  AppState.isLoggedIn = false;
  AppState.allItemsEverSeen = {};
  AppState.allDirectLinks = [];
  AppState.displayedState = {
    itemsHash: "",
    path: "",
  };
  AppState.filters = {
    likedVideos: false,
    favoriteVideos: false,
    state: "INIT",
  };
  AppState.downloadedURLs = [];
  // AppState.comfirmedDownloadedUrlsCount = 0;
  AppState.likedVideos = {};
  AppState.downloading = {
    isActive: false,
    isDownloadingAll: false,
    pausedAll: false,
    batchType: null,
    activeBatchUrls: [],
    batchProgress: null,
  };
  AppState.playlist = {
    currentId: null,
    currentName: "",
    requestUrl: "",
    itemIds: [],
    lastHydratedAt: 0,
    lastPrimedAt: 0,
    lastRequestSeenAt: 0,
    isHydrating: false,
  };
  AppState.ui = {
    downloaderPositionType: "bottom-right",
    live_ETTPD_CUSTOM_POS: null,
    isPreferenceBoxOpen: false,
    isScrapperBoxOpen: false,
    isDownloaderClosed: false,
    isRatePopupOpen: false,
    isDragging: false,
    hasSeenShowButtonHint: false,
    hasSeenFilePathHint: false,
    hasDismissedExperimentalHdBanner: false,
    hasSeenDownloadMessagesNotice: false,
    themeMode: "dark",
    autoSwipeConfigurations: {
      nextClickTimeout: null,
      countdownInterval: null,
      remainingTime: 0,
    },
  };
  AppState.downloadPreferences = {
    skipFailedDownloads: false,
    skipAds: true,
    autoScrollMode: "off",
    includeCSV: false,
    fullPathTemplate: {},
    showFolderPicker: false,
    showDownloadMessages: false,
    disableConfetti: false,
    experimentalHd: true,
  };
  // Set default
  localStorage.setItem(
    STORAGE_KEYS.SELECTED_FULL_PATH_TEMPLATE,
    JSON.stringify(
      FILE_STORAGE_LOCATION_TEMPLATE_PRESETS.find((it) => it.isDefault),
    ),
  );
  // Default template
  AppState.downloadPreferences.fullPathTemplate =
    FILE_STORAGE_LOCATION_TEMPLATE_PRESETS.find((it) => it.isDefault);
  localStorage.setItem(
    STORAGE_KEYS.SELECTED_BULK_PATH_TEMPLATE,
    JSON.stringify(DEFAULT_BULK_PATH_TEMPLATE),
  );
  AppState.downloadPreferences.bulkPathTemplate = DEFAULT_BULK_PATH_TEMPLATE;

  console.log("AppState has been reset to defaults.");
}

export default AppState;
