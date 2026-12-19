/**
 * The page's height follows what the person can see (`visualViewport`), so the soft keyboard pushes the message box up instead of
 * covering it or scrolling the header out of view. Android's web view resizes the page itself (the viewport's `interactive-widget`),
 * iPhone's does not: it shrinks the visual viewport and scrolls the page, which this undoes.
 */
export function trackViewport(): () => void {
  const viewport = window.visualViewport;
  if (!viewport) return () => {};
  const apply = () => {
    document.documentElement.style.setProperty("--vvh", `${viewport.height}px`);
    // How far the keyboard covers the page's own viewport (iPhone keeps that one full height): what a sheet fixed to the bottom lifts by.
    const covered = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
    document.documentElement.style.setProperty("--kb", `${covered}px`);
    if (viewport.offsetTop > 0 || window.scrollY > 0) window.scrollTo(0, 0);
  };
  viewport.addEventListener("resize", apply);
  viewport.addEventListener("scroll", apply);
  apply();
  return () => {
    viewport.removeEventListener("resize", apply);
    viewport.removeEventListener("scroll", apply);
  };
}
