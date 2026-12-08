const clamp = (value, min, max) => Math.min(Math.max(min, value), Math.max(min, max));

export function normalizeOwlPosition(value) {
  return value && Number.isFinite(value.left) && Number.isFinite(value.top)
    ? { left: value.left, top: value.top } : null;
}

export function getOwlLayout(viewport, savedPosition, {isCampusMap = false, isMessagesPage = false} = {}) {
  const {left = 0, top = 0, width, height, mobile, headerBottom, navTop, composerTop} = viewport;
  const gap = 8;
  const right = left + width;
  const bottom = top + height;
  const visibleEdge = (value) => Number.isFinite(value) && value > top && value < bottom;
  const footer = visibleEdge(navTop) ? navTop : bottom;
  const upper = visibleEdge(headerBottom) ? headerBottom + gap : top + gap;
  // When the soft keyboard leaves very little room, allow the panel to cover the page header.
  const panelTop = footer - upper >= 240 ? upper : top + gap;
  const panelBottom = Math.max(panelTop + 1, footer - gap);
  const size = Math.max(1, Math.min(isCampusMap ? (mobile ? 64 : 96) : mobile ? 84 : 132, width - 16, height - 16));
  const launcherBottom = Math.min(footer - (mobile ? 12 : 24),
    isMessagesPage && visibleEdge(composerTop) ? composerTop - 12 : Infinity,
    isCampusMap ? bottom - (mobile ? 184 : 96) : Infinity);
  const defaultLeft = right - size - (mobile ? 12 : 24);
  const defaultTop = launcherBottom - size;
  const desired = mobile || isCampusMap ? null : normalizeOwlPosition(savedPosition);
  const minLauncherTop = launcherBottom - size >= upper ? upper : top + gap;
  const launcher = {
    left: clamp(desired?.left ?? defaultLeft, left + gap, right - size - gap),
    top: clamp(desired?.top ?? defaultTop, minLauncherTop, Math.max(minLauncherTop, launcherBottom - size)),
    size,
  };
  const panelWidth = Math.max(1, Math.min(mobile ? width - 16 : 400, width - 16));
  const maxHeight = Math.max(1, panelBottom - panelTop);
  const preferredHeight = Math.min(600, maxHeight);
  let y = panelTop;
  let h = preferredHeight;
  if (mobile) {
    h = maxHeight;
  } else {
    const above = launcher.top - gap - panelTop;
    const below = panelBottom - (launcher.top + size + gap);
    if (above >= preferredHeight || (above >= 320 && above >= below)) {
      h = Math.min(preferredHeight, above); y = launcher.top - gap - h;
    } else if (below >= 320) {
      h = Math.min(preferredHeight, below); y = launcher.top + size + gap;
    } else {
      y = panelBottom - h;
    }
  }
  return { launcher, panel: {
    left: mobile ? left + gap : clamp(launcher.left + size - panelWidth, left + gap, right - panelWidth - gap),
    top: y, width: panelWidth, height: h,
  }};
}
