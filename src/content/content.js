import { LANGUAGE_KEY, SUPPORTED_LOCALES } from "../modules/i18n/core.js";

// content.js
(() => {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[LANGUAGE_KEY]) window.postMessage({ type: "ETTPD_LANGUAGE_STATE", value: changes[LANGUAGE_KEY].newValue || "auto" }, location.origin);
  });
  window.addEventListener("message", event => {
    const data = event.data;
    if (event.source !== window || data?.type !== "ETTPD_LANGUAGE_REQUEST" || typeof data.id !== "string") return;
    if (data.value !== undefined && data.value !== "auto" && !Object.hasOwn(SUPPORTED_LOCALES, data.value)) return;
    const done = result => {
      const success = !chrome.runtime.lastError;
      window.postMessage({ type: "ETTPD_LANGUAGE_RESPONSE", id: data.id, success, value: data.value ?? result?.[LANGUAGE_KEY] ?? "auto" }, location.origin);
    };
    if (data.value === undefined) chrome.storage.local.get(LANGUAGE_KEY, done);
    else chrome.storage.local.set({ [LANGUAGE_KEY]: data.value }, done);
  });
  const DEBUG = () => globalThis?.AppStateETTVD?.debug?.active ?? false;
  const PENDING_RESUME_DOWNLOAD_KEY = "tik.tok::pendingResumeDownload";
  const SUPPORT_CLICK_KEY = "tik.tok::lastSupportedAt";
  const syncSupportClick = value => {
    const timestamp = Number(value);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return;
    try {
      const previous = Number(localStorage.getItem(SUPPORT_CLICK_KEY)) || 0;
      if (timestamp > previous) localStorage.setItem(SUPPORT_CLICK_KEY, String(timestamp));
      window.postMessage({ type: "SUPPORT_CLICK_STATE", timestamp: Math.max(timestamp, previous) }, window.location.origin);
    } catch {}
  };
  chrome.storage.local.get(SUPPORT_CLICK_KEY, values => syncSupportClick(values?.[SUPPORT_CLICK_KEY]));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[SUPPORT_CLICK_KEY]) syncSupportClick(changes[SUPPORT_CLICK_KEY].newValue);
  });

  // -------- Browser detection (API-first, UA fallback) --------
  function detectBrowserUA() {
    const ua = navigator.userAgent || "";
    if (/firefox/i.test(ua)) return "firefox";
    if (/edge|edg/i.test(ua)) return "edge";
    if (/opr|opera/i.test(ua)) return "opera";
    if (/chrome|chromium|crios/i.test(ua) && !/edge|edg|opr|opera/i.test(ua))
      return "chrome";
    if (/safari/i.test(ua) && !/chrome|chromium|crios/i.test(ua))
      return "safari";
    return "unknown";
  }

  function detectBrowserFromRuntime() {
    const runtime =
      typeof chrome !== "undefined" && chrome?.runtime
        ? chrome.runtime
        : typeof browser !== "undefined" && browser?.runtime
          ? browser.runtime
          : null;

    if (!runtime || typeof runtime.getURL !== "function") {
      return null;
    }

    try {
      const extensionUrl = runtime.getURL("/");

      if (typeof extensionUrl === "string") {
        if (extensionUrl.startsWith("moz-extension://")) return "firefox";
        if (extensionUrl.startsWith("chrome-extension://")) return "chrome";
        if (extensionUrl.startsWith("safari-web-extension://")) return "safari";
      }
    } catch {}

    return null;
  }

  function detectBrowser() {
    return detectBrowserFromRuntime() || detectBrowserUA();
  }

  function supportsBinaryRuntimeMessaging() {
    return detectBrowser() === "firefox";
  }

  // -------- Utilities --------
  function respondOnce(id) {
    let sent = false;
    return (payload) => {
      if (sent) return;
      sent = true;
      try {
        window.postMessage(
          { type: "BLOB_DOWNLOAD_RESPONSE", id, ...payload },
          "*",
        );
      } catch (e) {
        try {
          window.postMessage(
            {
              type: "BLOB_DOWNLOAD_RESPONSE",
              id,
              success: false,
              code: "ERR_POSTMESSAGE",
              error: String(e?.message || e),
            },
            "*",
          );
        } catch {}
      }
    };
  }

  function summarizeDownloadPayload(payload) {
    const arrayBuffer = getArrayBuffer(payload?.buffer);

    return {
      requestId: payload?.requestId || null,
      filename: payload?.filename || null,
      filenameLength:
        typeof payload?.filename === "string" ? payload.filename.length : null,
      showFolderPicker:
        typeof payload?.showFolderPicker === "boolean"
          ? payload.showFolderPicker
          : null,
      blobUrlPrefix:
        typeof payload?.blobUrl === "string"
          ? payload.blobUrl.slice(0, 32)
          : null,
      bufferBytes: arrayBuffer ? arrayBuffer.byteLength : null,
    };
  }

  function isArrayBuffer(value) {
    return (
      value instanceof ArrayBuffer ||
      Object.prototype.toString.call(value) === "[object ArrayBuffer]"
    );
  }

  function getArrayBuffer(value) {
    if (isArrayBuffer(value)) {
      return value;
    }

    if (ArrayBuffer.isView(value) && isArrayBuffer(value.buffer)) {
      const start = value.byteOffset || 0;
      const end = start + value.byteLength;
      return start === 0 && end === value.buffer.byteLength
        ? value.buffer
        : value.buffer.slice(start, end);
    }

    if (value && isArrayBuffer(value.buffer)) {
      const start =
        typeof value.byteOffset === "number" && value.byteOffset >= 0
          ? value.byteOffset
          : 0;
      const end =
        typeof value.byteLength === "number" && value.byteLength >= 0
          ? start + value.byteLength
          : value.buffer.byteLength;
      return start === 0 && end === value.buffer.byteLength
        ? value.buffer
        : value.buffer.slice(start, end);
    }

    return null;
  }

  function usePromiseRuntimeMessaging() {
    return (
      supportsBinaryRuntimeMessaging() &&
      typeof browser !== "undefined" &&
      typeof browser.runtime !== "undefined" &&
      typeof browser.runtime.sendMessage === "function"
    );
  }

  function persistPendingResumeDownload(payload) {
    try {
      localStorage.setItem(
        PENDING_RESUME_DOWNLOAD_KEY,
        JSON.stringify(payload),
      );
    } catch (error) {
      console.warn(
        "[Content Script] Failed to persist pending resume request:",
        error,
      );
    }
  }

  function dispatchResumeDownload(payload) {
    try {
      window.postMessage(
        {
          type: "RESUME_DOWNLOAD",
          payload,
        },
        "*",
      );
    } catch (error) {
      console.warn(
        "[Content Script] Failed to dispatch resume request to page:",
        error,
      );
    }
  }

  function sendMessage(action, payload) {
    const isDownloadAction =
      action === "downloadArrayBuffer" || action === "downloadBlobUrl";

    if (isDownloadAction && DEBUG()) {
      console.warn(
        "[Content Script] Forwarding download request to background",
        {
          action,
          ...summarizeDownloadPayload(payload),
        },
      );
    }

    return new Promise((resolve) => {
      const message = { action, payload };

      try {
        if (usePromiseRuntimeMessaging()) {
          browser.runtime
            .sendMessage(message)
            .then((response) => {
              if (isDownloadAction && response?.success !== true) {
                console.error(
                  "[Content Script] Background returned a failed download response",
                  {
                    action,
                    requestId: payload?.requestId || null,
                    code: response?.code || null,
                    error: response?.error || response?.message || null,
                    runtimeApi: "browser",
                  },
                );
              }

              resolve(response);
            })
            .catch((error) => {
              const errorMessage = error?.message || String(error);

              if (isDownloadAction) {
                console.error(
                  "[Content Script] Background transport error during download",
                  {
                    action,
                    ...summarizeDownloadPayload(payload),
                    error: errorMessage,
                    runtimeApi: "browser",
                  },
                );
              }

              resolve({ __transportError: errorMessage });
            });

          return;
        }

        chrome.runtime.sendMessage(message, (response) => {
          const lastErr = chrome.runtime.lastError;
          if (lastErr) {
            if (isDownloadAction) {
              console.error(
                "[Content Script] Background transport error during download",
                {
                  action,
                  ...summarizeDownloadPayload(payload),
                  error: lastErr.message,
                  runtimeApi: "chrome",
                },
              );
            }
            resolve({ __transportError: lastErr.message });
            return;
          }

          if (isDownloadAction && response?.success !== true) {
            console.error(
              "[Content Script] Background returned a failed download response",
              {
                action,
                requestId: payload?.requestId || null,
                code: response?.code || null,
                error: response?.error || response?.message || null,
                runtimeApi: "chrome",
              },
            );
          }

          resolve(response);
        });
      } catch (e) {
        if (isDownloadAction) {
          console.error(
            "[Content Script] Exception while sending download request to background",
            {
              action,
              ...summarizeDownloadPayload(payload),
              error: e?.message || String(e),
              runtimeApi: usePromiseRuntimeMessaging() ? "browser" : "chrome",
            },
          );
        }
        resolve({ __transportError: e?.message || String(e) });
      }
    });
  }

  function fetchBlobAsArrayBuffer(blobUrl) {
    return fetch(blobUrl).then((r) => {
      if (!r.ok) throw new Error(`Fetch failed with status ${r.status}`);
      return r.arrayBuffer();
    });
  }

  function shouldFallbackFromBlobResp(resp) {
    const msg = (resp?.error || resp?.__transportError || "").toLowerCase();
    // Firefox error surface; also catch Chrome oddities
    return (
      /access denied/.test(msg) ||
      /type error/.test(msg) ||
      /blob:/.test(msg) ||
      /invalid url/i.test(msg) ||
      /error processing url/i.test(msg)
    );
  }

  // -------- Main bridge: page -> content -> background --------
  window.addEventListener("message", (event) => {
    // Only accept messages from the page itself
    if (event.source !== window) return;

    const data = event.data;

    if (data?.type === "SUPPORT_CLICK_REQUEST") {
      sendMessage("recordSupportClick", {}).then(response => {
        if (response?.success) syncSupportClick(response.timestamp);
      });
      return;
    }

    if (data?.type === "BRAVE_DOWNLOAD_SETTINGS_REQUEST") {
      sendMessage("openBraveDownloadSettings", {}).then((response) => {
        window.postMessage(
          {
            type: "BRAVE_DOWNLOAD_SETTINGS_RESPONSE",
            id: data.id,
            success: response?.success === true,
          },
          window.location.origin,
        );
      });
      return;
    }

    // Handle extension state (enable/disable) bridge
    if (data?.type === "EXT_STATE_REQUEST") {
      const { id, action, enabled } = data;
      const reply = (response) =>
        window.postMessage(
          { type: "EXT_STATE_RESPONSE", id, ...response },
          "*",
        );

      if (action === "GET") {
        chrome.runtime.sendMessage({ action: "getState" }, (response) => {
          const lastErr = chrome.runtime.lastError;
          if (lastErr) {
            reply({ success: false, error: lastErr.message });
            return;
          }
          reply({ success: true, enabled: response?.enabled });
        });
        return;
      }

      if (action === "SET") {
        chrome.runtime.sendMessage(
          { action: "toggleState", enabled: !!enabled },
          () => {
            const lastErr = chrome.runtime.lastError;
            if (lastErr) {
              reply({ success: false, error: lastErr.message });
              return;
            }
            reply({ success: true, enabled: !!enabled });
          },
        );
        return;
      }

      reply({ success: false, error: `Unknown action: ${action}` });
      return;
    }

    // Handle progress storage requests (bridge to background)
    if (data?.type?.startsWith("PROGRESS_REQUEST_")) {
      const action = data.type.replace("PROGRESS_REQUEST_", "");
      const { id, data: payload } = data;

      function reply(response) {
        window.postMessage(
          {
            type: `PROGRESS_RESPONSE_${action}`,
            id,
            ...response,
          },
          "*",
        );
      }

      if (!chrome.runtime?.id) {
        reply({ success: false, error: "Extension context invalidated." });
        return;
      }

      // Map page actions to background actions
      const backgroundActionMap = {
        GET: "getProgress",
        SET: "setProgress",
        CLEAR: "clearProgress",
        DOWNLOAD_STATUS: "getDownloadStatuses",
      };

      const backgroundAction = backgroundActionMap[action];
      if (!backgroundAction) {
        reply({ success: false, error: `Unknown action: ${action}` });
        return;
      }

      // Forward to background script via chrome.runtime.sendMessage
      const messagePayload =
        action === "SET"
          ? { action: backgroundAction, progress: payload?.progress }
          : action === "DOWNLOAD_STATUS"
            ? { action: backgroundAction, downloadIds: payload?.downloadIds, waitForComplete: payload?.waitForComplete === true }
          : { action: backgroundAction };

      // Use chrome.runtime.sendMessage directly (like the blob download code does)
      chrome.runtime.sendMessage(messagePayload, (response) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr) {
          reply({
            success: false,
            error: lastErr.message || "Background script error",
          });
          return;
        }

        if (action === "DOWNLOAD_STATUS") {
          reply({
            success: response?.success === true,
            statuses: response?.statuses || [],
            error: response?.error,
          });
        } else if (action === "GET") {
          reply({
            success: response?.success !== false,
            progress: response?.progress || {},
            error: response?.error,
          });
        } else {
          reply({
            success: response?.success !== false,
            error: response?.error,
          });
        }
      });

      return;
    }

    // Handle blob download requests
    if (!data || data.type !== "BLOB_DOWNLOAD_REQUEST") return;

    const { id, payload } = data || {};
    const reply = respondOnce(id);

    // 25s watchdog to avoid hangs if bg never answers
    const watchdog = setTimeout(() => {
      reply({
        success: false,
        code: "ERR_CONTENT_TIMEOUT",
        error: "Timed out waiting for background response (25s)",
      });
    }, 25000);

    const finish = (out) => {
      clearTimeout(watchdog);
      reply(out);
    };

    // The runtime id disappears once the extension is updated or reloaded under an open page.
    if (!chrome.runtime?.id) {
      finish({
        success: false,
        code: "ERR_EXTENSION_RELOADED",
        error: "Extension context invalidated.",
      });
      return;
    }

    try {
      const browserName = detectBrowser();
      const { blobUrl, filename, showFolderPicker } = payload || {};

      if (DEBUG()) {
        console.warn("[Content Script] Received page download request", {
          requestId: id,
          browserName,
          filename,
          filenameLength: typeof filename === "string" ? filename.length : null,
          showFolderPicker,
          blobUrlPrefix:
            typeof blobUrl === "string" ? blobUrl.slice(0, 32) : typeof blobUrl,
        });
      }

      // Validate minimal payload (we tolerate missing blobUrl if future modes appear)
      if (typeof filename !== "string" || !filename.trim()) {
        const errorMsg = `Invalid filename in BLOB_DOWNLOAD_REQUEST: expected non-empty string, got ${typeof filename}${
          filename ? ` (length: ${filename.length})` : ""
        }`;
        console.error("[Content Script] ❌ Filename validation failed:", {
          requestId: id,
          filename,
          type: typeof filename,
          trimmed: filename?.trim(),
          error: errorMsg,
        });
        finish({
          success: false,
          code: "ERR_INVALID_FILENAME",
          error: errorMsg,
        });
        return;
      }

      // --- FIREFOX: always go ArrayBuffer -> background ---
      if (browserName === "firefox") {
        if (typeof blobUrl !== "string" || !blobUrl.startsWith("blob:")) {
          console.error(
            "[Content Script] Firefox download path received invalid blob URL",
            {
              requestId: id,
              browserName,
              blobUrl:
                typeof blobUrl === "string" ? blobUrl.slice(0, 64) : blobUrl,
              filename,
            },
          );
          finish({
            success: false,
            code: "ERR_INVALID_BLOB_URL",
            error: "Invalid blob URL. Expected a 'blob:' URL string.",
          });
          return;
        }

        if (DEBUG()) {
          console.warn(
            "[Content Script] Firefox download path converting blob URL to ArrayBuffer",
            {
              requestId: id,
              browserName,
              filename,
            },
          );
        }

        fetchBlobAsArrayBuffer(blobUrl)
          .then((buffer) => {
            if (DEBUG()) {
              console.warn(
                "[Content Script] Blob URL converted to ArrayBuffer for Firefox download",
                {
                  requestId: id,
                  browserName,
                  bytes: buffer.byteLength,
                  filename,
                },
              );
            }

            return sendMessage("downloadArrayBuffer", {
              buffer,
              filename,
              requestId: id,
              showFolderPicker,
            });
          })
          .then((resp) => {
            if (!resp || typeof resp.success !== "boolean") {
              finish({
                success: false,
                code: "ERR_NO_RESPONSE",
                error:
                  resp?.__transportError ||
                  "Background returned no/invalid response",
              });
              return;
            }
            finish({
              success: resp.success,
              code: resp.code || (resp.success ? "OK" : "ERR_BACKGROUND"),
              error: resp.error || null,
              downloadId: resp.downloadId,
            });
          })
          .catch((e) => {
            console.error(
              "[Content Script] Firefox ArrayBuffer download flow failed",
              {
                requestId: id,
                browserName,
                filename,
                error: e?.message || String(e),
              },
            );
            finish({
              success: false,
              code: "ERR_FETCH_BLOB",
              error: e?.message || String(e),
            });
          });

        return;
      }

      // --- Chrome-like browsers: try blob URL and surface the error if it fails ---
      if (typeof blobUrl === "string" && blobUrl.startsWith("blob:")) {
        if (DEBUG()) {
          console.warn("[Content Script] Trying blob URL download path", {
            requestId: id,
            browserName,
            filename,
            showFolderPicker,
          });
        }

        // Attempt direct blob URL path
        sendMessage("downloadBlobUrl", {
          blobUrl,
          filename,
          requestId: id,
          showFolderPicker,
        }).then((resp) => {
          // Successful background response
          if (resp && resp.success === true) {
            finish({
              success: true,
              code: resp.code || "OK",
              error: null,
              downloadId: resp.downloadId,
            });
            return;
          }

          // Decide if we should fallback to ArrayBuffer route
          const shouldFallback =
            supportsBinaryRuntimeMessaging() &&
            browserName !== "firefox" &&
            shouldFallbackFromBlobResp(resp);

          if (!shouldFallback) {
            console.error(
              "[Content Script] Blob URL download failed without fallback",
              {
                requestId: id,
                browserName,
                filename,
                code: resp?.code || null,
                error:
                  resp?.error ||
                  resp?.__transportError ||
                  "Background returned no/invalid response",
              },
            );

            // return the error we got
            finish({
              success: false,
              code: resp?.code || "ERR_BACKGROUND",
              error:
                resp?.error ||
                resp?.__transportError ||
                "Background returned no/invalid response",
            });
            return;
          }

          if (DEBUG()) {
            console.warn(
              "[Content Script] Blob URL download failed; falling back to ArrayBuffer",
              {
                requestId: id,
                browserName,
                filename,
                code: resp?.code || null,
                error:
                  resp?.error ||
                  resp?.__transportError ||
                  "Background returned no/invalid response",
              },
            );
          }

          // Fallback: fetch blob content and send ArrayBuffer
          fetchBlobAsArrayBuffer(blobUrl)
            .then((buffer) => {
              if (DEBUG()) {
                console.warn(
                  "[Content Script] Blob URL converted to ArrayBuffer for fallback download",
                  {
                    requestId: id,
                    browserName,
                    bytes: buffer.byteLength,
                    filename,
                  },
                );
              }

              return sendMessage("downloadArrayBuffer", {
                buffer,
                filename,
                requestId: id,
                showFolderPicker,
              });
            })
            .then((resp2) => {
              if (!resp2 || typeof resp2.success !== "boolean") {
                finish({
                  success: false,
                  code: "ERR_NO_RESPONSE",
                  error:
                    resp2?.__transportError ||
                    "Background returned no/invalid response",
                });
                return;
              }
              finish({
                success: resp2.success,
                code: resp2.code || (resp2.success ? "OK" : "ERR_BACKGROUND"),
                error: resp2.error || null,
                downloadId: resp2.downloadId,
              });
            })
            .catch((e) => {
              console.error(
                "[Content Script] ArrayBuffer fallback download flow failed",
                {
                  requestId: id,
                  browserName,
                  filename,
                  error: e?.message || String(e),
                },
              );
              finish({
                success: false,
                code: "ERR_FETCH_BLOB",
                error: e?.message || String(e),
              });
            });
        });

        return;
      }

      // If we reach here, we have no usable blobUrl
      console.error(
        "[Content Script] No usable blob URL for download request",
        {
          requestId: id,
          browserName,
          filename,
          blobUrl: typeof blobUrl === "string" ? blobUrl.slice(0, 64) : blobUrl,
        },
      );
      finish({
        success: false,
        code: "ERR_INVALID_BLOB_URL",
        error: "Invalid or missing blob URL.",
      });
    } catch (e) {
      console.error(
        "[Content Script] Unexpected error while bridging page download",
        {
          requestId: id,
          error: e?.message || String(e),
        },
      );
      finish({
        success: false,
        code: "ERR_CONTENT_THROW",
        error: e?.message || String(e),
      });
    }
  });
})();

// ----------------- Resource Injection (unchanged, just scoped tidy) -----------------
(() => {
  // Helper function to check if extension is enabled
  // Note: This runs at document_start, so we use localStorage as immediate fallback
  // The state will be synced from background by the content script
  function isExtensionEnabled() {
    try {
      const stored = localStorage.getItem("tik.tok::extensionEnabled");
      return stored !== "false"; // Default to true if not set
    } catch (err) {
      return true; // Default to enabled
    }
  }

  const resources = [
    { type: "script", src: "js/confetti.browser.min.js", isModule: true },
    { type: "script", src: "js/injex.js", isModule: true },
    { type: "link", href: "styles/injex.css" },
  ];

  const inject = () => {
    // Check if extension is disabled before injecting resources
    if (!isExtensionEnabled()) {
      console.log(
        "[Extension] Extension is disabled. Skipping resource injection.",
      );
      return;
    }

    try {
      const manifestVersion = chrome.runtime?.getManifest?.().version;
      if (manifestVersion) {
        document.documentElement?.setAttribute(
          "data-ettpd-extension-version",
          manifestVersion,
        );
      }
    } catch {}

    resources.forEach(({ type, href, src, isModule }) => {
      const existing = document.querySelector(
        `${href ? `${type}[href="${chrome.runtime.getURL(href)}"]` : ""}${
          href && src ? ", " : ""
        }${src ? `${type}[src="${chrome.runtime.getURL(src)}"]` : ""}`,
      );
      if (existing) return;

      const el = document.createElement(type);
      el.setAttribute("data-injected", "true");

      if (type === "link") {
        el.rel = "stylesheet";
        if (href) el.href = chrome.runtime.getURL(href);
      } else if (type === "script") {
        if (src) {
          el.src = chrome.runtime.getURL(src);
          el.type = isModule ? "module" : "text/javascript";
        }
      }
      (document.head || document.documentElement).appendChild(el);
    });
  };

  inject();

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (
        Array.from(m.addedNodes).some(
          (node) => node.nodeType === 1 && node.tagName === "HEAD",
        )
      ) {
        inject();
        break;
      }
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  // Sync extension state from background (IndexedDB) into localStorage
  // so early page checks see the authoritative value
  if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
    const STATE_KEY = "tik.tok::extensionEnabled";
    let lastKnownEnabled = (() => {
      try {
        const stored = localStorage.getItem(STATE_KEY);
        if (stored === null) return true;
        return stored !== "false";
      } catch {
        return true;
      }
    })();

    const syncFromBackground = () => {
      return new Promise((resolve) => {
        chrome.runtime.sendMessage({ action: "getState" }, (resp) => {
          const lastErr = chrome.runtime.lastError;
          if (lastErr) {
            console.warn("Failed to read state from background:", lastErr);
            resolve();
            return;
          }
          if (resp && typeof resp.enabled !== "undefined") {
            const newState = !!resp.enabled;
            lastKnownEnabled = newState;
            try {
              localStorage.setItem(STATE_KEY, resp.enabled ? "true" : "false");
              console.log(
                "[EXT_POWER] content.js synced initial state:",
                newState,
              );
            } catch (err) {
              console.warn(
                "Failed to sync extension state to localStorage:",
                err,
              );
            }
          }
          resolve();
        });
      });
    };

    const handleStateChange = (enabledNow) => {
      const previousState = lastKnownEnabled;
      lastKnownEnabled = enabledNow;

      try {
        localStorage.setItem(STATE_KEY, enabledNow ? "true" : "false");
      } catch (err) {
        console.warn(
          "Failed to sync extension state change to localStorage:",
          err,
        );
      }

      // If extension was disabled and gets enabled again, refresh the page so scripts reattach
      if (previousState === false && enabledNow === true) {
        console.log(
          "[EXT_POWER] content.js triggering page reload (disabled -> enabled transition detected)",
        );
        try {
          setTimeout(() => {
            console.log("[EXT_POWER] content.js executing page reload now");
            window.location.reload();
          }, 200);
        } catch (err) {
          console.warn("[EXT_POWER] Failed to reload page:", err);
        }
      }
    };

    // Set up message listener FIRST before syncing, to catch any broadcasts
    if (chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (
          msg?.action === "stateBroadcast" &&
          typeof msg.enabled !== "undefined"
        ) {
          const enabledNow = !!msg.enabled;

          console.log("[EXT_POWER] content.js received stateBroadcast:", {
            enabledNow,
            lastKnownEnabled,
            sender: sender?.id,
          });

          handleStateChange(enabledNow);

          // Respond to acknowledge receipt (for background script)
          if (sendResponse) {
            try {
              sendResponse({ success: true });
            } catch {}
          }
          return true; // Keep channel open for async response
        }

        // Handle resume download action from popup
        if (msg?.action === "resumeDownload") {
          const { payload } = msg;
          const { username, tabName, isCollection, collectionUrl } =
            payload || {};
          const resumePayload = {
            username,
            tabName,
            isCollection,
            collectionUrl,
          };
          console.log("[Content Script] Received resume request:", {
            username,
            tabName,
            isCollection,
            collectionUrl,
          });

          persistPendingResumeDownload(resumePayload);
          dispatchResumeDownload(resumePayload);

          if (sendResponse) {
            try {
              sendResponse({ success: true });
            } catch {}
          }
          return true;
        }
      });
      console.log("[EXT_POWER] content.js message listener registered");
    }

    // Also listen for chrome.storage changes as a secondary signal
    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local" || !changes[STATE_KEY]) return;

        const newVal = changes[STATE_KEY].newValue;
        const enabledNow = !(newVal === "false" || newVal === false);

        console.log("[EXT_POWER] content.js storage.onChanged:", {
          newVal,
          enabledNow,
          lastKnownEnabled,
        });

        handleStateChange(enabledNow);
      });
    }

    // Sync immediately after setting up listener
    syncFromBackground();
  }
})();
