const viewports = new WeakMap();

export function previewScrollViewport(event) {
  let viewport = viewports.get(event);
  if (!viewport) {
    viewport = event.target.getBoundingClientRect();
    viewports.set(event, viewport);
  }
  return viewport;
}
