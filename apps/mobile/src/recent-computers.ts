import AsyncStorage from "@react-native-async-storage/async-storage";
import { parseHostInput } from "./host-target";

export interface RecentComputer {
  origin: string;
  name: string;
}

const KEY = "app.recentDirectComputers";
let pending = Promise.resolve();

async function readList(): Promise<RecentComputer[]> {
  const raw = await AsyncStorage.getItem(KEY);
  if (!raw) return [];
  try {
    const entries: unknown = JSON.parse(raw);
    return Array.isArray(entries)
      ? entries.filter(
          (item) =>
            item &&
            typeof item.origin === "string" &&
            parseHostInput(item.origin)?.origin === item.origin &&
            typeof item.name === "string",
        )
      : [];
  } catch {
    return [];
  }
}

export async function recentComputers(lastOrigin?: string) {
  await pending;
  const list = await readList();
  if (lastOrigin && !list.some((item) => item.origin === lastOrigin))
    list.unshift({ origin: lastOrigin, name: new URL(lastOrigin).host });
  return list;
}

export function updateRecentComputer(origin: string, name?: string) {
  const update = pending.then(async () => {
    const list = (await readList()).filter((item) => item.origin !== origin);
    if (name) list.unshift({ origin, name });
    await AsyncStorage.setItem(KEY, JSON.stringify(list.slice(0, 8)));
  });
  pending = update.catch(() => {});
  return update;
}
