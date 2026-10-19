/** Shared by App, SettingsDialog and UpdateNotice, so none of them imports another's component module. */
export const SETTINGS_KEY = ["settings"] as const;
export const UPDATE_KEY = ["update"] as const;

/** A rejected IPC call's plain message. One helper for the whole app, defined with the runbooks store. */
export { errorText } from "../runbooks/store";
