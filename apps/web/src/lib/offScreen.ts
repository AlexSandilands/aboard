let observer: IntersectionObserver | undefined;

/**
 * Keeps `data-off-screen` on an element while it is scrolled out of sight, for the CSS of an animation without end to
 * pause on. The browser goes on ticking one nobody can see. One observer for all of them. Returns the cleanup.
 */
export function markOffScreen(element: Element): () => void {
  observer ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) target.toggleAttribute("data-off-screen", !isIntersecting);
  });
  observer.observe(element);
  return () => observer?.unobserve(element);
}
