/* AI Content Badges — reading YouTube's own AI label from YouTube's watch data.
 * Shared by content.js and the tests (tests/youtube*.test.js, tests/live/), so a change in YouTube's format is caught.
 *
 * There is no official way to read the label: the Data API's status.containsSyntheticMedia is "not returned by
 * videos.list". The YouTube page itself loads the watch data from youtubei/v1/next (internal, undocumented). Requested
 * in English (hl: "en") without cookies, the label does not depend on the user's language. Seen Dec 2026:
 * - description: howThisWasMadeSectionViewModel.bodyHeader = "Made with AI"
 *   (the same section says "Auto-dubbed" for automatic dubbing — not an AI label for the video),
 * - logged-in German page: listItemViewModel.trailingLabel = "Mit KI erstellt",
 * - title badge: metadataBadgeRenderer.accessibilityData.label = "AI: Content was made with AI".
 * The help link (support answer 15447836) is shared by several notes, so only the label text tells them apart.
 */
"use strict";
var AISCAN_YT = (() => {
  const LABELS = new Set(["mit ki erstellt", "made with ai", "altered or synthetic content"]);
  const EN_BADGE = "ai: content was made with ai";
  const CLIENT_VERSION = "2.20261217.11.00"; // used when the page's own version cannot be read
  const ENDPOINT = "/youtubei/v1/next?prettyPrint=false";

  const isLabel = s => LABELS.has(String(s || "").replace(/\s+/g, " ").trim().toLowerCase());

  /** Request body for the watch data of one video, in English. */
  function requestBody(id, clientVersion) {
    return JSON.stringify({ context: { client: { clientName: "WEB", clientVersion: clientVersion || CLIENT_VERSION, hl: "en", gl: "US" } }, videoId: id });
  }

  /** The label in the watch data: its text, or null. Throws if the answer is for another video.
   *  Only the description and the title badges are searched, not recommendations or comments. */
  function labelInWatchData(d, id) {
    if (!d || !d.currentVideoEndpoint || !d.currentVideoEndpoint.watchEndpoint ||
        d.currentVideoEndpoint.watchEndpoint.videoId !== id) throw new Error("answer is for another video");
    let found = null;
    const walk = (o, depth) => {
      if (found || !o || typeof o !== "object" || depth > 40) return;
      const h = o.howThisWasMadeSectionViewModel;
      if (h && h.bodyHeader && isLabel(h.bodyHeader.content)) { found = h.bodyHeader.content.trim(); return; }
      const li = o.listItemViewModel;
      if (li && li.trailingLabel && isLabel(li.trailingLabel.content)) { found = li.trailingLabel.content.trim(); return; }
      for (const k in o) walk(o[k], depth + 1);
    };
    for (const p of d.engagementPanels || []) {
      const r = p && p.engagementPanelSectionListRenderer;
      if (r && r.content && r.content.structuredDescriptionContentRenderer) walk(r.content.structuredDescriptionContentRenderer, 0);
    }
    if (found) return found;
    for (const c of watchResults(d)) {
      for (const b of ((c.videoPrimaryInfoRenderer || {}).badges) || []) {
        const m = b.metadataBadgeRenderer;
        if (m && m.accessibilityData && String(m.accessibilityData.label || "").trim().toLowerCase() === EN_BADGE) return "Made with AI";
      }
    }
    return null;
  }

  function watchResults(d) {
    const r = (((d.contents || {}).twoColumnWatchNextResults || {}).results || {}).results;
    return (r && r.contents) || [];
  }

  /** What the label check relies on, for the live test: is the "How this was made" section (any note) or the
   *  description panel still where the parser looks? */
  function structure(d) {
    let howSections = 0, descriptionPanels = 0;
    const walk = (o, depth) => {
      if (!o || typeof o !== "object" || depth > 40) return;
      if (o.howThisWasMadeSectionViewModel) howSections++;
      for (const k in o) walk(o[k], depth + 1);
    };
    for (const p of d.engagementPanels || []) {
      const r = p && p.engagementPanelSectionListRenderer;
      if (r && r.content && r.content.structuredDescriptionContentRenderer) { descriptionPanels++; walk(r.content.structuredDescriptionContentRenderer, 0); }
    }
    return { howSections, descriptionPanels, primaryInfo: watchResults(d).some(c => c.videoPrimaryInfoRenderer) };
  }

  return { LABELS, EN_BADGE, CLIENT_VERSION, ENDPOINT, isLabel, requestBody, labelInWatchData, structure };
})();
