import { useEffect, useRef, useState } from "react";

/** Whether a file is one the pane can show as a page. */
export const isHtml = (name: string) => /\.html?$/i.test(name);

/**
 * An HTML file as a page, its scripts running, kept apart from the app and from the network (`apps/desktop/src/html-preview.ts`). The main
 * process gives its address; `version` changes when the file was read again, so that the page is loaded again too.
 */
export function FilesHtml({
  chatId,
  path,
  name,
  version,
}: {
  chatId: string;
  path: string;
  name: string;
  version: unknown;
}) {
  const [page, setPage] = useState<string | null | undefined>(undefined);
  const read = useRef<unknown>(undefined);
  useEffect(() => {
    // Run again when a hidden pane is shown: the page that is there stays.
    if (read.current === version) return;
    let live = true;
    setPage(undefined);
    void window.jai.htmlPage(chatId, path).then((address) => {
      if (!live) return;
      read.current = version;
      setPage(address);
    });
    return () => {
      live = false;
    };
  }, [chatId, path, version]);
  if (page === undefined) return <p className="fp-note fp-empty-note">Loading…</p>;
  if (page === null) return <p className="fp-note fp-empty-note">This page could not be shown.</p>;
  return <webview className="fp-html" src={page} partition="jai-html-preview" title={name} />;
}
