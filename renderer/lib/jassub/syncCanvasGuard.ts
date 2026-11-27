/**
 * Prevents the entire preview in "video compose" from turning black on Windows (appeared after introducing JASSUB in 3.9.0).
 *
 * Root cause: JASSUB creates a WebGL2 / WebGL1 / 2D context inside its Worker with `desynchronized: true`
 * (low-latency canvas), which is hardcoded upstream and not exposed as an option (as of 2.5.20). Upstream issue #70
 * (https://github.com/ThaUnknown/jassub/issues/70, titled "desynchronized: true causes black
 * background/rendering artifacts on Windows"; reporter used an NVIDIA laptop, which is a different environment from
 * the VMware VM here) reports the same black background / rendering artifacts on Windows caused by this flag, and maintainers will not change the default.
 *
 * Mechanism (steps 1, 2, and 4 come from Chromium 124 / Electron 30 source code; the "turns black" step in 3 is inferred;
 * the whole chain is supported by A/B tests on real hardware below):
 *  1. When a WebGL context has `desynchronized`, Windows uses a DXGI swap chain, making the canvas a
 *     DirectComposition overlay candidate (blink's `drawing_buffer.cc`: `is_overlay_candidate` includes
 *     `using_swap_chain_`).
 *  2. Candidates are only promoted to an overlay layer when nothing is drawn on top of them; once occluded, a canvas with
 *     alpha cannot be used as an underlay and falls back to normal compositing (viz's `dc_layer_overlay.cc`: `IsOccluded` / `IsUnderlayAllowed`).
 *     The only element covering the subtitle canvas in the preview is the SubtitleCanvas drag handle: normally `opacity-0`,
 *     shown only when the mouse enters the preview area, and not rendered at all when there is no subtitle text.
 *     Thus when "moving the mouse to the left panel / pausing / playing / no subtitles currently", the canvas gets promoted,
 *     matching the exact trigger conditions observed in 3.9.0.
 *  3. In environments where overlays are only software-implemented (the repro machine has a VMware SVGA virtual GPU;
 *     `chrome://gpu` `overlayInfo` shows all formats as SOFTWARE), the promoted layer renders pure black and even covers
 *     the `<video>` native progress bar: compositor screenshots (`capturePage`) look normal, OS screenshots show the whole
 *     presentation area as 0, and overlay count increases from 2 -> 3 after the mouse leaves the video area.
 *  4. OffscreenCanvas 2D contexts do not use a swap chain for `desynchronized`: `offscreen_canvas.cc`'s resource
 *     provider has no low-latency branch; only `HTMLCanvasElement` 2D contexts do (`canvas_rendering_context_host.cc`).
 *
 * Real-machine (Win11 / VMware VM) A/B verification: forcing `desynchronized` back to `true` immediately reproduces the black screen,
 * and switching back to the release build (with this guard) immediately fixes it; switching the rendering backend to 2D or placing
 * a clock element above the subtitle canvas also prevents the black screen even when `true` is forced
 * -- consistent with the mechanism above: the guard removes the trigger condition itself (swap chain)
 * without relying on whether anything is layered above the canvas.
 *
 * Approach: do not patch JASSUB or change its defaults -- wrap `OffscreenCanvas.prototype.getContext` inside its Worker,
 * and on Windows only, rewrite "request desynchronized" to "do not request". Because context attributes cannot be changed
 * after the first `getContext` call and the canvas is handed to the Worker to create its context, interception must happen
 * inside the Worker at context creation time.
 * This module is injected before JASSUB's Worker entry by `renderer/lib/jassub-worker-guard-loader.js`,
 * so it runs before any renderer; the Worker is only created when a compose preview exists, so its impact is scoped to that.
 * Injection only applies to JASSUB's default Worker entry (`dist/worker/worker.js`): if the app passes a custom
 * `workerUrl` to JASSUB, the running Worker will not receive this injection and the guard will not be installed.
 * Currently the app does not pass a custom URL, which is guarded by tests in `renderer/lib/__tests__/jassubWorkerGuardWiring.test.ts`.
 *
 * If the loader rule stops matching, the build will not fail and the guard would silently disappear, so "it is actually taking effect"
 * is verified at three levels:
 *  - Unit test (the wiring test above): rule matches JASSUB's real Worker entry and the app does not pass a custom `workerUrl`;
 *  - Post-build check (`scripts/check-jassub-worker-guard.mjs`, run in CI after `yarn build`): build output includes the guard;
 *  - E2E (`scripts/e2e/compose-sync-canvas.mjs`, run manually): the guarded Worker executes this before the renderer,
 *    and no `desynchronized: true` attribute reaches native `getContext`.
 *
 * Other platforms keep upstream behavior unchanged (the issue was only observed on Windows; gating minimizes the scope of change).
 * Trade-off: the subtitle canvas no longer uses low-latency rendering and is composited synchronously with the page -- no perceptible impact on edit preview.
 *
 * Why not other approaches (do not swap to one just because it "looks simpler"):
 *  - Force JASSUB to use the 2D renderer: JASSUB has no such option and would still need patching or intercepting `getContext`;
 *    it also loses GPU compositing and relies on Chromium implementation detail #4 above, which could break across versions.
 *  - Permanently place an element above the subtitle canvas or add a near-identity CSS filter on an ancestor (upstream community workaround):
 *    relies on compositor occlusion / layer heuristics to "happen to" avoid promotion, depending on layout state and Chromium version,
 *    while the canvas still draws to a swap chain -- which is also why this issue is intermittent
 *    (only tested alongside other mitigations when verified in this project, not independently verified).
 *  - Replace JASSUB: `@jellyfin/libass-wasm` uses a 2D canvas without requesting `desynchronized` so it avoids this issue,
 *    but lacks WebGL and has a different API (preview depends on JASSUB-specific APIs like `manualRender` / `addFonts` / `setTrack` / `getEvents`);
 *    rewriting the preview pipeline and re-benchmarking fonts and performance is a much larger change than a `getContext` guard. Keep as fallback.
 *
 * If upstream adds this option or fixes the issue, remove the entire set together: the corresponding rule in `renderer/next.config.js`,
 * this directory, `renderer/lib/jassub-worker-guard-loader.js`, `scripts/check-jassub-worker-guard.mjs`,
 * `scripts/e2e/compose-sync-canvas.mjs`, their unit tests (`renderer/lib/__tests__/jassubWorkerGuard*`),
 * `check:jassub-guard` / `test:e2e:compose-sync-canvas` in `package.json`, and the corresponding steps in `ci.yml`.
 */

// Allows other code (e.g., E2E tests) to check whether the guard is installed in the Worker.
export const SYNC_CANVAS_GUARD: unique symbol = Symbol.for(
  'video-dubbing.syncCanvasGuard',
);

type GetContext = (
  this: unknown,
  contextId?: string,
  attributes?: unknown,
  ...rest: unknown[]
) => unknown;
type GuardedGetContext = GetContext & { [SYNC_CANVAS_GUARD]?: true };

export interface GuardScope {
  OffscreenCanvas?: {
    prototype: {
      getContext(
        this: unknown,
        contextId?: string,
        attributes?: unknown,
        ...rest: unknown[]
      ): unknown;
    };
  };
  navigator?: { userAgent?: string };
}

// Windows builds of Chromium / Electron always contain "Windows NT" in the UA string.
const isWindows = (scope: GuardScope) =>
  /Windows/.test(scope.navigator?.userAgent ?? '');

// Only clone and modify attributes when `desynchronized` is actually requested; forward everything else as-is and never mutate caller-provided objects.
function withoutDesynchronized(attributes: unknown): unknown {
  if (
    attributes &&
    typeof attributes === 'object' &&
    (attributes as { desynchronized?: unknown }).desynchronized
  ) {
    return { ...attributes, desynchronized: false };
  }
  return attributes;
}

/**
 * Installs the guard in the current (Worker) global scope. Returns whether it was actually installed:
 * returns false without modifying anything if not on Windows, missing OffscreenCanvas, or already installed.
 */
export function installSyncCanvasGuard(
  scope: GuardScope = globalThis as unknown as GuardScope,
): boolean {
  const proto = scope.OffscreenCanvas?.prototype;
  if (!proto || !isWindows(scope)) return false;

  const original = proto.getContext as GuardedGetContext;
  if (original[SYNC_CANVAS_GUARD]) return false;

  const guarded: GuardedGetContext = function (
    this: unknown,
    contextId,
    attributes,
    ...rest
  ) {
    return original.call(
      this,
      contextId,
      withoutDesynchronized(attributes),
      ...rest,
    );
  };
  guarded[SYNC_CANVAS_GUARD] = true;
  proto.getContext = guarded;
  return true;
}
