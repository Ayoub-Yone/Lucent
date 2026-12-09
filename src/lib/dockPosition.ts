type DockPoint = { x: number; y: number };
type DockBounds = { left: number; top: number; width: number; height: number };
type Viewport = { width: number; height: number };

function axisAnchor(position: number, travel: number): number {
  return travel > 0 ? Math.min(1, Math.max(0, position / travel)) : 0.5;
}

/** Fractions of available travel keep the whole bar in view after a move or a screen resize. */
export function dockAnchorForMove(start: DockBounds, viewport: Viewport, dx: number, dy: number): DockPoint {
  return {
    x: axisAnchor(start.left + dx, viewport.width - start.width),
    y: axisAnchor(start.top + dy, viewport.height - start.height),
  };
}
