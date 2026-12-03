// Lazily loads the vendored Mediabunny build (MPL-2.0, see vendor/README.md).
// It is served from this site, so analysis never depends on a CDN.

let mediabunnyPromise = null;

export function loadMediabunny() {
  if (!mediabunnyPromise) {
    mediabunnyPromise = import("./vendor/mediabunny.min.js").catch((error) => {
      mediabunnyPromise = null;
      throw error;
    });
  }
  return mediabunnyPromise;
}
