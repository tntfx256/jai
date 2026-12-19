/**
 * Chromium's permission requests in the window's session (the default one; the Browser pane's pages have their own, browser.ts). Until
 * dictation, nothing here asked for the camera or microphone, and Electron grants every request a session has no handler for. Now the
 * main window's own page may ask for the microphone, for audio only (docs/voice-plan.md, Step 3); a `media` request for video, or from
 * any other page or frame, is refused. Every other permission is granted as before: the window uses `navigator.clipboard`, and the
 * hidden holder window of the agent's views shares the session. macOS's own microphone prompt and grant still apply on top of this.
 */
type Contents = { mainFrame?: unknown; isDestroyed(): boolean } | null | undefined;
type RequestDetails = {
  mediaTypes?: string[];
  requestingUrl?: string;
  isMainFrame?: boolean;
};
type CheckDetails = {
  mediaType?: string;
  requestingUrl?: string;
  securityOrigin?: string;
  isMainFrame?: boolean;
};

const fromAppFile = (url: string | undefined) => {
  try {
    return new URL(String(url)).protocol === "file:";
  } catch {
    return false;
  }
};

/** Whether a `media` request is the main window's page asking for audio and nothing else. */
export function allowMediaRequest(
  contents: unknown,
  details: RequestDetails,
  main: Contents,
): boolean {
  if (!main || main.isDestroyed() || contents !== main) return false;
  if (details.isMainFrame === false) return false;
  const types = details.mediaTypes ?? [];
  if (types.length === 0 || types.some((type) => type !== "audio")) return false;
  return fromAppFile(details.requestingUrl);
}

/** The same rule for Chromium's synchronous checks (device lists and the like): no video, and only the main window's page. */
export function allowMediaCheck(
  contents: unknown,
  requestingOrigin: string,
  details: CheckDetails,
  main: Contents,
): boolean {
  if (!main || main.isDestroyed() || contents !== main) return false;
  if (details.isMainFrame === false) return false;
  if (details.mediaType === "video") return false;
  return fromAppFile(details.requestingUrl ?? details.securityOrigin ?? requestingOrigin);
}

type SessionLike = {
  setPermissionRequestHandler(
    handler: (
      contents: unknown,
      permission: string,
      callback: (granted: boolean) => void,
      details: RequestDetails,
    ) => void,
  ): void;
  setPermissionCheckHandler(
    handler: (
      contents: unknown,
      permission: string,
      requestingOrigin: string,
      details: CheckDetails,
    ) => boolean,
  ): void;
};

export function installMediaPermission(session: SessionLike, main: () => Contents) {
  session.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(permission === "media" ? allowMediaRequest(contents, details ?? {}, main()) : true),
  );
  session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    permission === "media"
      ? allowMediaCheck(contents, requestingOrigin, details ?? {}, main())
      : true,
  );
}
