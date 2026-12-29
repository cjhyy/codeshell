import { fileURLToPath } from "node:url";

const pictures = new Set([
  "/assets/beian.png",
  "/assets/ridge-day.webp",
  "/assets/ridge-night.webp",
  "/assets/ridge-studio.webp",
]);

/** Serve only known local artwork, after the test's exact-origin check. */
export function websiteArtwork(request) {
  const { pathname, search } = new URL(request.url());
  if (
    request.method() !== "GET" ||
    request.resourceType() !== "image" ||
    search ||
    !pictures.has(pathname)
  )
    return;
  return fileURLToPath(new URL(`../../app/public${pathname}`, import.meta.url));
}
