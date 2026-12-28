import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Files that an application shows, plays or edits. Whatever macOS could run or
 * unpack instead is not a document here: scripts, programs, installers, disk
 * images, archives, files that point to others and Office files with macros. */
const DOCUMENTS = new Set(
  (
    "txt text md markdown rtf log csv tsv json jsonl xml yaml yml toml html htm pdf epub " +
    "doc docx xls xlsx ppt pptx odt ods odp pages numbers key " +
    "png jpg jpeg gif webp heic heif tif tiff bmp svg psd " +
    "mp3 m4a wav aif aiff flac aac ogg mp4 m4v mov mkv webm avi srt vtt"
  ).split(" "),
);

export const LAUNCH_CONTENT_NOTE =
  "Nothing was launched: urls may hold only web links (http, https) and the full paths of folders and documents that exist. Launch the application without the rest, and ask the user to open it.";

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function openable(item: unknown): Promise<string> {
  if (typeof item !== "string") throw new Error("not a path or link");
  if (/^https?:/i.test(item)) return new URL(item).href;
  const path = /^file:/i.test(item)
    ? fileURLToPath(item)
    : item.replace(/^~(?=\/|$)/, () => homedir());
  if (!isAbsolute(path)) throw new Error("not a full path");
  const real = await realpath(path);
  const type = extname(real).slice(1).toLowerCase();
  const info = await stat(real);
  const folder = info.isDirectory();
  // A document suffix alone does not make an executable or a device a document.
  if (!folder && (!info.isFile() || (info.mode & 0o111) !== 0))
    throw new Error("not a regular non-executable file");
  // An application is a folder too, whatever its name says.
  const program = folder && (await exists(join(real, "Contents")));
  if (!program && (type ? DOCUMENTS.has(type) : folder)) return real;
  throw new Error("neither a document nor a folder");
}

/** What `launch_app` may open along with the application, as the driver is to
 * have it: a file by its real path, so that it opens the one looked at here.
 * Undefined when anything else is among it. */
export function launchContent(urls: unknown): Promise<string[] | undefined> {
  if (!Array.isArray(urls)) return Promise.resolve(undefined);
  return Promise.all(urls.map(openable)).catch(() => undefined);
}
