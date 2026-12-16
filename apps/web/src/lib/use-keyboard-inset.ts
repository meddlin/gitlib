import { useEffect } from "react";

/**
 * Keeps `--keyboard-inset` on the root element at how much of the bottom of the layout viewport is hidden, which on
 * a phone or tablet is the on-screen keyboard. iOS and Android shrink only the visual viewport when the keyboard
 * opens, so anything fixed to the bottom of the screen ends up behind it; bottom sheets and the chat panel use the
 * variable to sit on top of the keyboard instead. Zero on desktops, and while the page is pinch-zoomed.
 */
export function useKeyboardInset(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // The layout viewport's height; the larger of the two, as browsers differ in which (if either) shrinks with the keyboard.
        const layout = Math.max(window.innerHeight, document.documentElement.clientHeight);
        const hidden = layout - viewport.height - viewport.offsetTop;
        const inset = viewport.scale > 1.01 ? 0 : Math.max(0, Math.round(hidden));
        root.style.setProperty("--keyboard-inset", `${inset}px`);
      });
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      root.style.removeProperty("--keyboard-inset");
    };
  }, []);
}
