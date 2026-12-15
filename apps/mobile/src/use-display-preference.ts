import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useState } from "react";
import { preference, type Choice, type Preference } from "./display-state";

const preferences = {
  grouping: preference(AsyncStorage, "grouping"),
  usageRange: preference(AsyncStorage, "usageRange"),
};

export function useDisplayPreference<K extends Preference>(name: K) {
  const setting = preferences[name] as ReturnType<typeof preference<K>>;
  const [value, setValue] = useState(setting.current);
  useEffect(() => {
    let active = true;
    void setting.restore().then(() => {
      if (active) setValue(setting.current());
    });
    return () => {
      active = false;
    };
  }, [setting]);
  return [
    value,
    (next: Choice<K>) => {
      void setting.choose(next);
      setValue(setting.current());
    },
  ] as const;
}
