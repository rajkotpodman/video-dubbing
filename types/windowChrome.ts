/** macOS hiddenInset traffic light positioning (consistent with main/helpers/windowChrome.ts) */
export const MAC_TRAFFIC_LIGHT_POSITION = { x: 14, y: 14 } as const;

/**
 * Top sidebar clearance: traffic light y + button group height (~30px) + spacing from Logo.
 * Buttons are slightly larger on Sequoia / Tahoe, so use a conservative value.
 */
export const MAC_SIDEBAR_TRAFFIC_LIGHT_CLEARANCE = 56;

/** Windows / Linux titleBarOverlay right-side system caption buttons width reservation */
export const WIN_CAPTION_BUTTONS_WIDTH = 138;

/** Aligned with top bar h-11 */
export const TITLE_BAR_OVERLAY_HEIGHT = 44;
