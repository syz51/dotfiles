// Layer 1 — Extended Playwright UX Physics ($0 deterministic checks):
// - WCAG AA contrast (4.5:1 normal, 3:1 large)
// - Controls without accessible names
// - Images without alt text
// - Horizontal overflow (scrollWidth > innerWidth + 1)
// - Mobile tap targets >= 40px on narrow viewports (< 600px; WCAG 2.5.8 exempts inline <a> and inline <button> inside [data-ui-role="prose"])
// - Unintended text clipping (scrollWidth > clientWidth without tooltip/title)
// - Viewport-clipped modals / popovers
// - Overlapping interactive siblings
// - Prose measure (45–80ch on [data-ui-role="prose"])
// - CLS == 0 via PerformanceObserver
// - Scroll-anchor stability across multi-step journeys
// - Keyboard focus-ring visibility & Esc focus-restore probe
const SAMPLES = 8;
export const MIN_MOBILE_TAP_PX = 40;
export const PROSE_MIN_CH = 45;
export const PROSE_MAX_CH = 80;
export const SCROLL_TOLERANCE_PX = 4;

async function pageChecks(narrowWidth, minTapPx, proseMinCh, proseMaxCh, samples) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const rgba = (color) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, bottom) => [0, 1, 2].map((i) => top[i] * top[3] + bottom[i] * (1 - top[3])).concat(1);
  const probe = document.createElement("div");
  probe.style.background = "Canvas";
  document.documentElement.append(probe);
  const canvasColor = rgba(getComputedStyle(probe).backgroundColor);
  probe.remove();

  const luminance = ([r, g, b]) => {
    const channel = (value) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const ratio = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const opacity = (el) => {
    let value = 1;
    for (let node = el; node; node = node.parentElement) value *= Number(getComputedStyle(node).opacity);
    return value;
  };
  const visible = (el) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 1 && box.height > 1 && style.visibility === "visible" && style.display !== "none" && opacity(el) > 0;
  };
  const background = (el) => {
    const layers = [];
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.backgroundImage !== "none") return null;
      const color = rgba(style.backgroundColor);
      if (color[3] > 0) layers.push(color);
      if (color[3] >= 0.999) break;
    }
    return layers.reverse().reduce((below, layer) => over(layer, below), canvasColor);
  };
  const sample = (list, item) => {
    if (list.length < samples) list.push(item);
  };
  const short = (value) => value.replace(/\s+/g, " ").trim().slice(0, 50);
  const describe = (el) =>
    `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.className && typeof el.className === "string" ? `.${el.className.trim().split(/\s+/).slice(0, 3).join(".")}` : ""}`.slice(0, 80);

  // 1. WCAG AA Contrast + 2. Unintended text clipping
  const contrast = { count: 0, unknown: 0, checked: 0, samples: [] };
  const clippedText = { count: 0, samples: [] };
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "PATH", "G"]);
  const SKIP_CLIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "INPUT", "TEXTAREA", "SELECT", "OPTION", "IFRAME", "CANVAS", "VIDEO"]);

  for (const el of document.body.querySelectorAll("*")) {
    const tag = el.tagName.toUpperCase();
    if (SKIP_TAGS.has(tag) || el.closest("svg")) continue;
    if (!visible(el) || el.closest("[aria-hidden=true]")) continue;
    const own = [...el.childNodes].filter((node) => node.nodeType === 3 && node.textContent.trim()).map((node) => node.textContent).join(" ");
    const style = getComputedStyle(el);

    if (own.trim() && !el.closest(":disabled, [aria-disabled=true]")) {
      const behind = background(el);
      if (!behind) {
        contrast.unknown++;
      } else {
        const color = rgba(style.color);
        const text = over([color[0], color[1], color[2], color[3] * opacity(el)], behind);
        const size = parseFloat(style.fontSize);
        const required = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
        const value = ratio(text, behind);
        contrast.checked++;
        if (value < required) {
          contrast.count++;
          sample(contrast.samples, { selector: describe(el), text: short(own), ratio: Math.round(value * 100) / 100, required });
        }
      }
    }

    if (!SKIP_CLIP_TAGS.has(tag) && own.trim()) {
      const clipsX = style.overflowX === "hidden" || style.overflowX === "clip";
      const isFlexOrGrid =
        style.display === "flex" ||
        style.display === "inline-flex" ||
        style.display === "grid" ||
        style.display === "inline-grid";
      const hasEffectiveEllipsis = clipsX && style.textOverflow === "ellipsis" && !isFlexOrGrid;
      const hasTooltip = Boolean(
        el.getAttribute("title")?.trim() ||
        el.closest("[title]")?.getAttribute("title")?.trim() ||
        el.hasAttribute("data-tooltip") ||
        el.getAttribute("aria-describedby"),
      );
      // Tooltip exemption applies ONLY when effective ellipsis is active; hard-clipped overflow-x
      // (including flex/inline-flex/grid containers that neutralize text-overflow: ellipsis) always flags.
      const exempt = hasEffectiveEllipsis && hasTooltip;
      if (clipsX && !exempt && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) {
        clippedText.count++;
        sample(clippedText.samples, {
          selector: describe(el),
          text: short(own),
          scrollWidth: Math.round(el.scrollWidth),
          clientWidth: Math.round(el.clientWidth),
          reason: hasEffectiveEllipsis
            ? "ellipsis without tooltip"
            : isFlexOrGrid
              ? `hard-clipped (${style.display} disables ellipsis)`
              : "hard-clipped without ellipsis",
        });
      }
    }
  }

  // 3. Accessible names, 4. >= 40px mobile tap targets, 5. Overlapping interactive siblings
  const accessibleName = (el) => {
    const label = el.getAttribute("aria-label");
    if (label?.trim()) return label;
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const text = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ").trim();
      if (text) return text;
    }
    if (el.labels?.length) {
      const text = [...el.labels].map((item) => item.textContent).join(" ").trim();
      if (text) return text;
    }
    if (!["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName) && el.textContent.trim()) return el.textContent;
    for (const img of el.querySelectorAll("img[alt], [aria-label]")) {
      const text = (img.getAttribute("alt") ?? img.getAttribute("aria-label") ?? "").trim();
      if (text) return text;
    }
    for (const attribute of ["title", "placeholder"]) if (el.getAttribute(attribute)?.trim()) return el.getAttribute(attribute);
    if (el.tagName === "INPUT" && ["submit", "button", "reset"].includes(el.type) && el.value) return el.value;
    return "";
  };

  const INTERACTIVE_SELECTOR = "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=checkbox], [role=switch], [role=tab], [role=menuitem]";
  const INLINE_BUTTON_DISPLAYS = new Set(["inline", "inline-block", "inline-flex"]);
  // Blink computes <button style="display: inline"> as "inline-block", so identify inline
  // prose buttons (WCAG 2.5.8) by inline-level display inside an ancestor [data-ui-role="prose"]
  // whose enclosing inline formatting context contains visible non-control text.
  const isInlineProseButton = (el, style) => {
    if (el.tagName !== "BUTTON" || !INLINE_BUTTON_DISPLAYS.has(style.display)) return false;
    const prose = el.parentElement?.closest('[data-ui-role="prose"]');
    if (!prose) return false;
    let block = el.parentElement;
    while (block && block !== prose) {
      const bDisplay = getComputedStyle(block).display;
      if (bDisplay !== "inline" && bDisplay !== "contents") break;
      block = block.parentElement;
    }
    if (!block) return false;
    const hasInlineProseText = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          if (child.textContent.trim()) return true;
        } else if (child.nodeType === 1) {
          const tag = child.tagName.toUpperCase();
          if (SKIP_TAGS.has(tag) || child.matches(INTERACTIVE_SELECTOR)) continue;
          const cStyle = getComputedStyle(child);
          if (cStyle.display === "none" || cStyle.visibility !== "visible" || Number(cStyle.opacity) === 0) continue;
          if (cStyle.display !== "inline" && cStyle.display !== "contents") continue;
          if (hasInlineProseText(child)) return true;
        }
      }
      return false;
    };
    return hasInlineProseText(block);
  };

  const unlabeled = { count: 0, samples: [] };
  const targets = { count: 0, minPx: minTapPx, samples: [] };
  const overlappingSiblings = { count: 0, samples: [] };
  const narrow = window.innerWidth < narrowWidth;
  const controls = [...document.querySelectorAll(INTERACTIVE_SELECTOR)];
  const byParent = new Map();

  for (const el of controls) {
    if (!visible(el)) continue;
    const style = getComputedStyle(el);
    if (!accessibleName(el).trim()) {
      unlabeled.count++;
      sample(unlabeled.samples, describe(el));
    }
    if (style.pointerEvents !== "none" && el.parentElement) {
      const list = byParent.get(el.parentElement) ?? [];
      const clientRects = Array.from(el.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      const rects = clientRects.length > 0 ? clientRects : [el.getBoundingClientRect()];
      list.push({ el, rects });
      byParent.set(el.parentElement, list);
    }
    // Inline links and inline buttons inside running prose are exempt from mobile tap target size (WCAG 2.5.8).
    const isInlineProseLink = el.tagName === "A" && style.display === "inline";
    if (!narrow || isInlineProseLink || isInlineProseButton(el, style)) continue;
    const boxes = [el, ...(el.labels ?? [])].map((node) => node.getBoundingClientRect());
    const width = Math.max(...boxes.map((box) => box.width));
    const height = Math.max(...boxes.map((box) => box.height));
    if (width < minTapPx || height < minTapPx) {
      targets.count++;
      sample(targets.samples, `${describe(el)} ${Math.round(width)}x${Math.round(height)} (<${minTapPx}px)`);
    }
  }

  for (const siblings of byParent.values()) {
    if (siblings.length < 2) continue;
    for (let i = 0; i < siblings.length; i++) {
      for (let j = i + 1; j < siblings.length; j++) {
        const a = siblings[i];
        const b = siblings[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        let maxOverlap = null;
        for (const ra of a.rects) {
          for (const rb of b.rects) {
            const ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
            const oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
            if (ox > 2 && oy > 2 && (!maxOverlap || ox * oy > maxOverlap.area)) {
              maxOverlap = { ox, oy, area: ox * oy };
            }
          }
        }
        if (maxOverlap) {
          overlappingSiblings.count++;
          sample(overlappingSiblings.samples, {
            a: describe(a.el),
            b: describe(b.el),
            overlap: `${Math.round(maxOverlap.ox)}x${Math.round(maxOverlap.oy)}px`,
          });
        }
      }
    }
  }

  // 6. Missing image alt text
  const missingAlt = { count: 0, samples: [] };
  for (const img of document.querySelectorAll("img:not([alt])")) {
    if (!visible(img)) continue;
    missingAlt.count++;
    sample(missingAlt.samples, describe(img));
  }

  // 7. Viewport-clipped modals / popovers
  const clippedOverlays = { count: 0, samples: [] };
  const overlays = new Set(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"], [data-ui-role="modal"], [data-ui-role="popover"]'));
  try {
    for (const el of document.querySelectorAll(":popover-open")) overlays.add(el);
  } catch { /* older engines */ }
  for (const el of overlays) {
    if (!visible(el)) continue;
    const rect = el.getBoundingClientRect();
    let reason = null;
    if (rect.left < -1 || rect.top < -1 || rect.right > window.innerWidth + 1 || rect.bottom > window.innerHeight + 1) {
      reason = "clipped by viewport";
    } else if (getComputedStyle(el).position !== "fixed") {
      for (let anc = el.parentElement; anc && anc !== document.body && anc !== document.documentElement; anc = anc.parentElement) {
        const aStyle = getComputedStyle(anc);
        const clips = aStyle.overflowX === "hidden" || aStyle.overflowX === "clip" || aStyle.overflowY === "hidden" || aStyle.overflowY === "clip";
        if (!clips) continue;
        const aRect = anc.getBoundingClientRect();
        if (rect.left < aRect.left - 1 || rect.top < aRect.top - 1 || rect.right > aRect.right + 1 || rect.bottom > aRect.bottom + 1) {
          reason = `clipped by ancestor ${describe(anc)}`;
          break;
        }
      }
    }
    if (reason) {
      clippedOverlays.count++;
      sample(clippedOverlays.samples, {
        selector: describe(el),
        rect: `${Math.round(rect.left)},${Math.round(rect.top)}..${Math.round(rect.right)},${Math.round(rect.bottom)}`,
        viewport: `${window.innerWidth}x${window.innerHeight}`,
        reason,
      });
    }
  }

  // 8. Prose measure (45–80ch on [data-ui-role="prose"])
  const proseMeasure = { count: 0, checked: 0, samples: [] };
  for (const el of document.querySelectorAll('[data-ui-role="prose"]')) {
    if (!visible(el)) continue;
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    const chProbe = document.createElement("span");
    chProbe.textContent = "0000000000";
    chProbe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;pointer-events:none;font:inherit;letter-spacing:inherit;";
    el.appendChild(chProbe);
    const chPx = chProbe.getBoundingClientRect().width / 10;
    chProbe.remove();
    if (chPx <= 0) continue;
    const contentWidth = Math.max(0, box.width - parseFloat(style.paddingLeft || "0") - parseFloat(style.paddingRight || "0"));
    const chars = Math.round((contentWidth / chPx) * 10) / 10;
    proseMeasure.checked++;
    const tooWide = chars > proseMaxCh;
    const tooNarrow = !narrow && chars < proseMinCh;
    if (tooWide || tooNarrow) {
      proseMeasure.count++;
      sample(proseMeasure.samples, {
        selector: describe(el),
        ch: chars,
        range: narrow ? `<=${proseMaxCh}ch` : `${proseMinCh}-${proseMaxCh}ch`,
      });
    }
  }

  // 9. Cumulative Layout Shift (CLS == 0 via PerformanceObserver)
  const clsValue = await new Promise((resolve) => {
    let total = 0;
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve(Math.round(total * 10000) / 10000);
      }
    };
    try {
      const po = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) if (!entry.hadRecentInput) total += entry.value;
      });
      po.observe({ type: "layout-shift", buffered: true });
      setTimeout(() => {
        for (const entry of po.takeRecords()) if (!entry.hadRecentInput) total += entry.value;
        po.disconnect();
        done();
      }, 40);
    } catch {
      done();
    }
  });
  const cls = { value: clsValue, count: clsValue > 0 ? 1 : 0 };

  // 10. Scroll telemetry (for cross-step scroll-anchor stability in journeys)
  const anchors = [];
  for (const el of document.querySelectorAll("[data-ui-scroll-anchor]")) {
    if (!visible(el)) continue;
    anchors.push({
      selector: el.getAttribute("data-ui-scroll-anchor") || describe(el),
      scrollTop: Math.round(el.scrollTop),
      top: Math.round(el.getBoundingClientRect().top),
    });
  }

  const overflowDeltaPx = Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth));
  return {
    url: location.href,
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    overflowDeltaPx,
    scroll: { windowScrollY: Math.round(window.scrollY), anchors },
    contrast,
    unlabeled,
    targets,
    missingAlt,
    clippedText,
    clippedOverlays,
    overlappingSiblings,
    proseMeasure,
    cls,
  };
}

// Focus probe Step 1: record unfocused styles of Tab-focusable controls and open overlays.
function focusProbeInit() {
  const opacity = (el) => {
    let value = 1;
    for (let node = el; node; node = node.parentElement) value *= Number(getComputedStyle(node).opacity);
    return value;
  };
  const visible = (el) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 1 && box.height > 1 && style.visibility === "visible" && style.display !== "none" && opacity(el) > 0;
  };
  const tabFocusable = (el) => {
    const rawTab = el.getAttribute("tabindex");
    if (rawTab !== null && parseInt(rawTab, 10) < 0) return false;
    if (el.closest("[inert]")) return false;
    if (el.tabIndex < 0 && !(el.hasAttribute("contenteditable") && el.isContentEditable)) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility !== "visible") return false;
    if (el.getClientRects().length === 0) return false;
    if (typeof el.checkVisibility === "function" && !el.checkVisibility({ checkVisibilityCSS: true })) return false;
    return true;
  };
  const describe = (el) =>
    `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.className && typeof el.className === "string" ? `.${el.className.trim().split(/\s+/).slice(0, 3).join(".")}` : ""}`.slice(0, 80);

  const overlayNodes = new Set(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [data-ui-role="modal"], [data-ui-role="popover"]'));
  try {
    for (const el of document.querySelectorAll(":popover-open")) overlayNodes.add(el);
  } catch { /* ignore */ }
  const openOverlays = [...overlayNodes].filter(visible);
  const hadOverlay = openOverlays.length > 0;

  // Blur any currently focused element before snapshotting unfocused baselines so an
  // autofocused control inside an open dialog does not bake its focus ring into its baseline.
  if (document.activeElement && typeof document.activeElement.blur === "function") {
    document.activeElement.blur();
  }

  const focusables = [
    ...document.querySelectorAll(
      'a[href], button:not(:disabled), input:not(:disabled):not([type=hidden]), select:not(:disabled), textarea:not(:disabled), summary, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])',
    ),
  ].filter(tabFocusable);
  const baselines = new Map();
  for (const el of focusables) {
    const s = getComputedStyle(el);
    baselines.set(el, {
      outlineStyle: s.outlineStyle,
      outlineWidth: s.outlineWidth,
      outlineColor: s.outlineColor,
      boxShadow: s.boxShadow,
      borderColor: s.borderColor,
      backgroundColor: s.backgroundColor,
    });
  }

  // Reset Chromium's sequential focus starting point to the start of the active container
  // (the open overlay if one exists, otherwise document.body) so Tab always lands on the
  // first focusable control rather than wrapping past the last clicked element to <body>.
  const anchorParent = hadOverlay ? openOverlays[0] : document.body;
  if (anchorParent) {
    const sentinel = document.createElement("span");
    sentinel.tabIndex = -1;
    sentinel.style.cssText = "position:fixed;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none;";
    anchorParent.prepend(sentinel);
    sentinel.focus({ preventScroll: true });
    sentinel.remove();
  }

  window.__uiFocusProbe = {
    hadOverlay,
    openOverlays,
    overlayLabels: openOverlays.map(describe),
    focusableCount: focusables.length,
    baselines,
  };
  return { hadOverlay, focusableCount: focusables.length };
}

// Focus probe Step 2 (runs right after Playwright `--press Tab`): verify visible focus ring.
function focusRingCheck() {
  const probe = window.__uiFocusProbe;
  if (!probe || probe.focusableCount === 0) return { tested: false, count: 0, samples: [] };
  const describe = (el) =>
    `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.className && typeof el.className === "string" ? `.${el.className.trim().split(/\s+/).slice(0, 3).join(".")}` : ""}`.slice(0, 80);
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) {
    return { tested: true, count: 1, samples: ["Tab did not move focus to any visible interactive control"] };
  }
  const s = getComputedStyle(active);
  const base = probe.baselines.get(active);
  const colorAlpha = (c) => {
    if (!c || c === "transparent") return 0;
    const m = c.match(/rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([0-9.]+))?\)/);
    return m ? (m[1] === undefined ? 1 : Number(m[1])) : 1;
  };
  const hasOutline = s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 && colorAlpha(s.outlineColor) > 0;
  const hasShadowChange = Boolean(base && s.boxShadow !== base.boxShadow && s.boxShadow !== "none");
  const hasBorderChange = Boolean(base && s.borderColor !== base.borderColor);
  const hasBgChange = Boolean(base && s.backgroundColor !== base.backgroundColor);
  if (!hasOutline && !hasShadowChange && !hasBorderChange && !hasBgChange) {
    return { tested: true, count: 1, samples: [`${describe(active)} has no visible keyboard focus ring`] };
  }
  return { tested: true, count: 0, samples: [], focused: describe(active) };
}

// Focus probe Step 3 (runs right after Playwright `--press Escape`): when an overlay was open,
// verify it dismissed and focus restored to a live control instead of dropping to body.
function escRestoreCheck() {
  const probe = window.__uiFocusProbe;
  if (!probe || !probe.hadOverlay) return { tested: false, count: 0, samples: [] };
  const opacity = (el) => {
    let value = 1;
    for (let node = el; node; node = node.parentElement) value *= Number(getComputedStyle(node).opacity);
    return value;
  };
  const visible = (el) => {
    if (!el.isConnected) return false;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 1 && box.height > 1 && style.visibility === "visible" && style.display !== "none" && opacity(el) > 0;
  };
  const samples = [];
  probe.openOverlays.forEach((el, idx) => {
    if (visible(el)) samples.push(`overlay ${probe.overlayLabels[idx]} stayed open after Escape`);
  });
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement || !active.isConnected) {
    samples.push("focus was lost to <body> after pressing Escape");
  }
  return { tested: true, count: samples.length, samples };
}

export const pageChecksExpression = (narrowWidth, minTapPx = MIN_MOBILE_TAP_PX) =>
  `(${pageChecks.toString()})(${narrowWidth}, ${minTapPx}, ${PROSE_MIN_CH}, ${PROSE_MAX_CH}, ${SAMPLES})`;
export const focusProbeInitExpression = () => `(${focusProbeInit.toString()})()`;
export const focusRingCheckExpression = () => `(${focusRingCheck.toString()})()`;
export const escRestoreCheckExpression = () => `(${escRestoreCheck.toString()})()`;

// Cross-step scroll-anchor stability for a multi-step journey.
export function evaluateScrollStability(stepRecords, journeySteps, tolerancePx = SCROLL_TOLERANCE_PX) {
  const samples = [];
  for (let i = 1; i < stepRecords.length; i++) {
    const stepDef = journeySteps[i];
    const prev = stepRecords[i - 1]?.checks;
    const curr = stepRecords[i]?.checks;
    if (!prev?.scroll || !curr?.scroll) continue;
    if (stepDef?.allowScrollShift) continue;
    const explicitScrollOrNav = (stepDef?.actions ?? []).some((a) => a.kind === "scroll" || a.kind === "goto");
    if (explicitScrollOrNav) continue;
    if (prev.url && curr.url && prev.url !== curr.url) continue;

    const winDelta = curr.scroll.windowScrollY - prev.scroll.windowScrollY;
    if (Math.abs(winDelta) > tolerancePx) {
      samples.push({
        step: stepDef?.id ?? `step-${i + 1}`,
        target: "window",
        before: prev.scroll.windowScrollY,
        after: curr.scroll.windowScrollY,
        delta: winDelta,
      });
    }
    const prevAnchors = new Map((prev.scroll.anchors ?? []).map((a) => [a.selector, a]));
    for (const anchor of curr.scroll.anchors ?? []) {
      const before = prevAnchors.get(anchor.selector);
      if (!before) continue;
      const delta = anchor.scrollTop - before.scrollTop;
      if (Math.abs(delta) > tolerancePx) {
        samples.push({
          step: stepDef?.id ?? `step-${i + 1}`,
          target: anchor.selector,
          before: before.scrollTop,
          after: anchor.scrollTop,
          delta,
        });
      }
    }
  }
  return { count: samples.length, samples };
}

// Merge per-step checks + scrollAnchor + focus probes into one journey shot checks object.
export function aggregateJourneyChecks(stepRecords, scrollAnchor, focusRing, escRestore) {
  const merged = {
    overflowX: false,
    overflowDeltaPx: 0,
    contrast: { count: 0, unknown: 0, checked: 0, samples: [] },
    unlabeled: { count: 0, samples: [] },
    targets: { count: 0, minPx: MIN_MOBILE_TAP_PX, samples: [] },
    missingAlt: { count: 0, samples: [] },
    clippedText: { count: 0, samples: [] },
    clippedOverlays: { count: 0, samples: [] },
    overlappingSiblings: { count: 0, samples: [] },
    proseMeasure: { count: 0, checked: 0, samples: [] },
    cls: { value: 0, count: 0 },
    scrollAnchor: scrollAnchor ?? { count: 0, samples: [] },
    focusRing: focusRing ?? { tested: false, count: 0, samples: [] },
    escRestore: escRestore ?? { tested: false, count: 0, samples: [] },
  };
  const pushSamples = (dest, list, prefix) => {
    for (const item of list ?? []) {
      if (dest.length >= SAMPLES) break;
      dest.push(typeof item === "string" ? `[${prefix}] ${item}` : { step: prefix, ...item });
    }
  };
  for (const step of stepRecords) {
    const c = step.checks;
    if (!c) continue;
    const tag = step.id ?? "step";
    if (c.overflowX) merged.overflowX = true;
    merged.overflowDeltaPx = Math.max(merged.overflowDeltaPx, c.overflowDeltaPx ?? 0);
    merged.contrast.count += c.contrast?.count ?? 0;
    merged.contrast.unknown += c.contrast?.unknown ?? 0;
    merged.contrast.checked += c.contrast?.checked ?? 0;
    pushSamples(merged.contrast.samples, c.contrast?.samples, tag);

    for (const key of ["unlabeled", "targets", "missingAlt", "clippedText", "clippedOverlays", "overlappingSiblings"]) {
      const part = c[key];
      if (!part) continue;
      merged[key].count += typeof part === "number" ? part : (part.count ?? 0);
      pushSamples(merged[key].samples, part.samples, tag);
    }
    merged.proseMeasure.count += c.proseMeasure?.count ?? 0;
    merged.proseMeasure.checked += c.proseMeasure?.checked ?? 0;
    pushSamples(merged.proseMeasure.samples, c.proseMeasure?.samples, tag);

    const clsVal = c.cls?.value ?? 0;
    if (clsVal > merged.cls.value) merged.cls.value = clsVal;
  }
  merged.cls.count = merged.cls.value > 0 ? 1 : 0;
  return merged;
}

export const PHYSICS_KEYS = [
  "overflow",
  "contrast",
  "unlabeled",
  "targets",
  "missingAlt",
  "clippedText",
  "clippedOverlays",
  "overlappingSiblings",
  "proseMeasure",
  "cls",
  "scrollAnchor",
  "focusRing",
  "escRestore",
];

// Aggregate Layer 1 UX physics defect counts over all shots of a version.
export function checkTotals(shots) {
  const totals = Object.fromEntries(PHYSICS_KEYS.map((key) => [key, 0]));
  for (const shot of shots) {
    const c = shot.checks;
    if (!c) continue;
    totals.overflow += c.overflowX ? 1 : 0;
    totals.contrast += c.contrast?.count ?? 0;
    totals.unlabeled += c.unlabeled?.count ?? 0;
    totals.targets += c.targets?.count ?? 0;
    totals.missingAlt += typeof c.missingAlt === "number" ? c.missingAlt : (c.missingAlt?.count ?? 0);
    totals.clippedText += c.clippedText?.count ?? 0;
    totals.clippedOverlays += c.clippedOverlays?.count ?? 0;
    totals.overlappingSiblings += c.overlappingSiblings?.count ?? 0;
    totals.proseMeasure += c.proseMeasure?.count ?? 0;
    totals.cls += c.cls?.count ?? (c.cls?.value > 0 ? 1 : 0);
    totals.scrollAnchor += c.scrollAnchor?.count ?? 0;
    totals.focusRing += c.focusRing?.count ?? 0;
    totals.escRestore += c.escRestore?.count ?? 0;
  }
  return totals;
}

export const sumPhysicsDefects = (totals) =>
  PHYSICS_KEYS.reduce((sum, key) => sum + (totals[key] ?? 0), 0);
