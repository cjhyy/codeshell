import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { SavedDrafts } from "./saved-drafts";

// The app's private storage, which iOS keeps out of iCloud backups. A browser
// has no such place, so the web build keeps drafts in memory only.
export const messageDrafts = Platform.OS === "web" ? undefined : new SavedDrafts(AsyncStorage);
const failed = () => console.warn("[codeshell] message drafts could not be cleared");

/** This computer was forgotten or its access ended: drop the text kept for it. */
export async function forgetMessageDrafts(origin: string) {
  await messageDrafts?.forget(origin).catch(failed);
}

/** Sign-out: drop the text kept for every computer. */
export async function forgetAllMessageDrafts() {
  await messageDrafts?.forgetAll().catch(failed);
}
