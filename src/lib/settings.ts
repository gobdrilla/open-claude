// settings.json ueber eigene Commands (src-tauri/src/lib.rs); gespeichert wird dort automatisch und beim Beenden.
import { invoke } from "@tauri-apps/api/core";

export const settings = {
  get: async <T>(key: string) => (await invoke<T | null>("settings_get", { key })) ?? undefined,
  set: (key: string, value: unknown) => invoke<void>("settings_set", { key, value }),
};
export type Store = typeof settings;
