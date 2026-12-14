/**
 * @fileoverview Layout measurement and Shadow DOM-safe popup positioning.
 */

import { patchClasses } from './domPatch.js';

function parseCssTransformScale(transformStr) {
  const raw = String(transformStr || '').trim();
  if (!raw || raw === 'none') return null;
  if (raw.startsWith('matrix3d(')) {
    const nums = raw
      .slice(9, -1)
      .split(',')
      .map((s) => Number.parseFloat(s.trim()));
    if (nums.length === 16 && nums.every(Number.isFinite)) {
      const scaleX = Math.hypot(nums[0], nums[1], nums[2]);
      const scaleY = Math.hypot(nums[4], nums[5], nums[6]);
      if (scaleX > 0.1 && scaleX < 10 && scaleY > 0.1 && scaleY < 10) {
        return { scaleX, scaleY };
      }
    }
    return null;
  }
  if (raw.startsWith('matrix(')) {
    const nums = raw
      .slice(7, -1)
      .split(',')
      .map((s) => Number.parseFloat(s.trim()));
    if (nums.length === 6 && nums.every(Number.isFinite)) {
      const scaleX = Math.hypot(nums[0], nums[1]);
      const scaleY = Math.hypot(nums[2], nums[3]);
      if (scaleX > 0.1 && scaleX < 10 && scaleY > 0.1 && scaleY < 10) {
        return { scaleX, scaleY };
      }
    }
  }
  return null;
}

export const POPOVER_WIDTH_SETTLED_EVENT = 'wm:popover-width-settled';

/**
 * 查找当前节点所属且正处于 150ms 宽度形变中的悬浮弹窗容器（`.wm-popover-panel.is-width-morphing`）。
 *
 * @param {Element|null|undefined} el
 * @returns {Element|null}
 */
export function findWidthMorphingPopover(el) {
  let cur = el;
  for (let depth = 0; cur && depth < 24; depth += 1) {
    if (cur.classList?.contains?.('wm-popover-panel')) {
      return cur.classList.contains('is-width-morphing') ? cur : null;
    }
    cur =
      cur.parentElement ||
      (cur.parentNode && cur.parentNode.nodeType === 1 ? cur.parentNode : null);
  }
  return null;
}

/**
 * 计算悬浮弹窗本次宽度形变的最终目标宽度差值（`targetW - currentW`），
 * 让内部图表在形变起始帧就能直接按最终落点宽度绘制一次，避免中途重复重算与收尾跳变。
 *
 * @param {Element|null|undefined} el
 * @returns {number}
 */
export function resolvePopoverMorphWidthDelta(el) {
  const popEl = findWidthMorphingPopover(el);
  if (!popEl) return 0;
  const targetW = Number(popEl.getAttribute?.('data-target-popover-w') || 0);
  const currentW = Number(
    popEl.offsetWidth || popEl.getBoundingClientRect?.()?.width || 0
  );
  if (targetW > 0 && currentW > 0) {
    return targetW - currentW;
  }
  return 0;
}

/**
 * 读取元素内容区可用宽度（`clientWidth` 扣除左右 `padding`，用于和子元素 `100%` 布局宽度精确对齐）。
 *
 * @param {Element|null|undefined} el
 * @returns {number}
 */
export function getElementContentWidth(el) {
  const clientW = Number(el?.clientWidth || 0);
  if (!(clientW > 0)) return 0;
  let padL = 0;
  let padR = 0;
  const getStyle =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle
      : typeof getComputedStyle === 'function'
        ? getComputedStyle
        : null;
  if (getStyle) {
    const cs = getStyle(el);
    const pl = Number.parseFloat(cs?.paddingLeft);
    const pr = Number.parseFloat(cs?.paddingRight);
    if (Number.isFinite(pl) && pl > 0) padL = pl;
    if (Number.isFinite(pr) && pr > 0) padR = pr;
  }
  return Math.max(0, clientW - padL - padR);
}

/**
 * 计算元素当前生效的视觉缩放比（例如入场动画 `scale(0.975)`），
 * 用于将受 `transform` 影响的 `getBoundingClientRect()` 还原为真实 CSS 布局像素。
 *
 * @param {Element|null|undefined} el
 * @param {Element|null|undefined} [stopEl]
 * @returns {{ scaleX: number, scaleY: number }}
 */
export function getVisualTransformScale(el, stopEl = null) {
  let scaleX = 1;
  let scaleY = 1;
  if (!el) return { scaleX, scaleY };
  const getStyle =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle
      : typeof getComputedStyle === 'function'
        ? getComputedStyle
        : null;
  if (getStyle) {
    let cur = el;
    for (let depth = 0; cur && depth < 16; depth++) {
      const parsed = parseCssTransformScale(getStyle(cur)?.transform);
      if (parsed) {
        scaleX *= parsed.scaleX;
        scaleY *= parsed.scaleY;
      }
      if (stopEl && cur === stopEl) break;
      cur = cur.parentElement || (cur.parentNode && cur.parentNode.nodeType === 1 ? cur.parentNode : null);
    }
  }

  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (Math.abs(scaleX - 1) <= 0.001) {
    const offsetW = Number(el.offsetWidth || 0);
    const rectW = Number(rect?.width || 0);
    if (offsetW >= 16 && rectW > 0) {
      const ratioX = rectW / offsetW;
      if (Number.isFinite(ratioX) && ratioX > 0.25 && ratioX < 4 && Math.abs(ratioX - 1) > 0.004) {
        scaleX = ratioX;
      }
    }
  }
  if (Math.abs(scaleY - 1) <= 0.001) {
    const offsetH = Number(el.offsetHeight || 0);
    const rectH = Number(rect?.height || 0);
    if (offsetH >= 16 && rectH > 0) {
      const ratioY = rectH / offsetH;
      if (Number.isFinite(ratioY) && ratioY > 0.25 && ratioY < 4 && Math.abs(ratioY - 1) > 0.004) {
        scaleY = ratioY;
      }
    }
  }

  return {
    scaleX: Number.isFinite(scaleX) && scaleX > 0.1 && scaleX < 10 ? scaleX : 1,
    scaleY: Number.isFinite(scaleY) && scaleY > 0.1 && scaleY < 10 ? scaleY : 1,
  };
}

const CLIPPING_OVERFLOW_RE = /(?:hidden|clip|auto|scroll)/i;

/**
 * 解析浮层所在的可视裁剪边界（兼容 Shadow DOM 悬浮窗 `.wm-popover-panel`、
 * 侧栏 `.app-shell`、自定义滚动容器 `.custom-scroll-content` 与窗口视口）。
 *
 * @param {HTMLElement} anchorRootEl
 * @returns {{ left: number, top: number, right: number, bottom: number, width: number, height: number } | null}
 */
export function resolvePopupBoundaryRect(anchorRootEl) {
  if (!anchorRootEl) return null;
  const winW = typeof window !== 'undefined' ? Number(window.innerWidth || 0) : 0;
  const winH = typeof window !== 'undefined' ? Number(window.innerHeight || 0) : 0;
  let boundLeft = 0;
  let boundTop = 0;
  let boundRight = winW > 0 ? winW : Infinity;
  let boundBottom = winH > 0 ? winH : Infinity;
  let hasBoundary = winW > 0 && winH > 0;

  const getStyle =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle
      : null;

  let cur = anchorRootEl.parentNode || null;
  while (cur) {
    if (cur.nodeType === 1 || typeof cur.getBoundingClientRect === 'function') {
      const cls = cur.classList;
      const isShell = Boolean(
        cls?.contains?.('wm-popover-panel') ||
          cls?.contains?.('wm-multi-panel') ||
          cls?.contains?.('app-shell') ||
          cls?.contains?.('custom-scroll-host') ||
          cls?.contains?.('custom-scroll-content')
      );
      let clipsX = isShell;
      let clipsY = isShell;
      if (!isShell && getStyle) {
        const cs = getStyle(cur);
        if (cs) {
          clipsX = CLIPPING_OVERFLOW_RE.test(cs.overflowX || cs.overflow || '');
          clipsY = CLIPPING_OVERFLOW_RE.test(cs.overflowY || cs.overflow || '');
        }
      }
      if (clipsX || clipsY) {
        const r = cur.getBoundingClientRect?.();
        if (r && r.width > 0 && r.height > 0) {
          hasBoundary = true;
          if (clipsX) {
            boundLeft = Math.max(boundLeft, r.left);
            boundRight = Math.min(boundRight, r.right);
          }
          if (clipsY) {
            boundTop = Math.max(boundTop, r.top);
            boundBottom = Math.min(boundBottom, r.bottom);
          }
        }
      }
    }
    // 到达 ShadowRoot 或文档顶层后停止，避免误受宿主页面外层容器干扰
    if (!cur.parentNode) break;
    cur = cur.parentNode;
  }

  if (!hasBoundary || !Number.isFinite(boundRight) || !Number.isFinite(boundBottom)) {
    return null;
  }
  const width = Math.max(0, boundRight - boundLeft);
  const height = Math.max(0, boundBottom - boundTop);
  if (width <= 0 || height <= 0) return null;
  return { left: boundLeft, top: boundTop, right: boundRight, bottom: boundBottom, width, height };
}

/**
 * 为锚定在触发器上的绝对定位下拉浮层执行水平/垂直碰撞检测与边界夹紧：
 * - 水平方向优先左对齐，右侧溢出时切右对齐，仍越界则直接夹紧在容器可视安全区内；
 * - 垂直方向底部空间不足且上方更宽裕时自动向上翻转（追加 `.is-above`），并按可用空间收紧 `max-height`。
 *
 * @param {HTMLElement} rootEl 定位基准容器 (`position: relative`)
 * @param {HTMLElement} triggerEl 触发按钮
 * @param {HTMLElement} popupEl 下拉浮层 (`position: absolute`)
 * @param {{ margin?: number, gap?: number, maxHeight?: number, minFlipSpace?: number }} [opts]
 */
export function positionAnchoredPopup(
  rootEl,
  triggerEl,
  popupEl,
  { margin = 6, gap = 4, maxHeight = 220, minFlipSpace = 140 } = {}
) {
  if (!rootEl || !triggerEl || !popupEl || !popupEl.style) return;
  if (popupEl.hasAttribute?.('hidden')) return;

  const rootRect = rootEl.getBoundingClientRect?.();
  const triggerRect = triggerEl.getBoundingClientRect?.();
  if (
    !rootRect ||
    !triggerRect ||
    !(triggerRect.width > 0 && triggerRect.height > 0)
  ) {
    return;
  }

  const bound = resolvePopupBoundaryRect(rootEl);
  if (!bound) return;

  // 清除旧的动态夹紧值以便读取自然布局宽度
  popupEl.style.left = '';
  popupEl.style.right = '';
  popupEl.style.top = '';
  popupEl.style.bottom = '';
  popupEl.style.minWidth = '';
  popupEl.style.maxWidth = '';
  popupEl.style.maxHeight = '';

  const availWidth = Math.max(120, Math.floor(bound.width - margin * 2));
  let cssMaxW = NaN;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const rawMaxW = window.getComputedStyle(popupEl)?.maxWidth;
    if (rawMaxW && rawMaxW !== 'none') {
      cssMaxW = Number.parseFloat(rawMaxW);
    }
  }
  const effectiveMaxW =
    Number.isFinite(cssMaxW) && cssMaxW > 0
      ? Math.max(120, Math.min(availWidth, Math.floor(cssMaxW)))
      : availWidth;
  popupEl.style.maxWidth = `${effectiveMaxW}px`;

  const rawRect = popupEl.getBoundingClientRect?.();
  // 优先读取 offsetWidth，避免入场动画 scale(0.975) 导致测宽偏小
  const naturalW = Math.max(
    Number(popupEl.offsetWidth || 0),
    Math.ceil(Number(rawRect?.width || 0))
  );
  if (naturalW > effectiveMaxW) {
    popupEl.style.minWidth = '0px';
  }
  const popupW = Math.min(
    effectiveMaxW,
    naturalW > 0 ? naturalW : Math.max(triggerRect.width, 210)
  );

  const safeLeft = bound.left + margin;
  const safeRight = bound.right - margin;
  const rawLeft = Number(rawRect?.left);
  const rawRight = Number(rawRect?.right);
  const hasRawBox = Number.isFinite(rawLeft) && Number.isFinite(rawRight) && rawRight > rawLeft;
  // 若入场缩放动画（如 scale(0.975)）正在首帧生效，按对称补偿还原终态边界再判断是否越界
  const scalePadX = hasRawBox ? Math.max(0, (popupW - (rawRight - rawLeft)) / 2) : 0;
  const naturalLeft = hasRawBox ? rawLeft - scalePadX : triggerRect.left;
  const naturalRight = hasRawBox
    ? Math.max(rawRight + scalePadX, naturalLeft + popupW)
    : naturalLeft + popupW;
  const fitsAsDefault = hasRawBox && naturalLeft >= safeLeft && naturalRight <= safeRight;

  if (!fitsAsDefault) {
    let targetLeft = triggerRect.left;
    if (targetLeft + popupW > safeRight) {
      const rightAlignedLeft = triggerRect.right - popupW;
      if (rightAlignedLeft >= safeLeft) {
        targetLeft = rightAlignedLeft;
      } else {
        targetLeft = Math.max(safeLeft, safeRight - popupW);
      }
    }
    if (targetLeft < safeLeft) {
      targetLeft = safeLeft;
    }

    const offsetLeft = Math.round(targetLeft - rootRect.left);
    popupEl.style.left = `${offsetLeft}px`;
    popupEl.style.right = 'auto';
  }

  const spaceBelow = Math.max(0, bound.bottom - triggerRect.bottom - gap - margin);
  const spaceAbove = Math.max(0, triggerRect.top - bound.top - gap - margin);
  const naturalH = Math.max(
    Number(popupEl.scrollHeight || 0),
    Number(popupEl.offsetHeight || 0),
    Math.ceil(Number(rawRect?.height || 0))
  );
  const desiredH = maxHeight > 0 ? Math.min(maxHeight, naturalH || maxHeight) : naturalH || 240;
  const shouldOpenAbove =
    spaceBelow < Math.min(desiredH, minFlipSpace) && spaceAbove > spaceBelow;

  patchClasses(popupEl, { 'is-above': shouldOpenAbove });
  if (shouldOpenAbove) {
    popupEl.style.top = 'auto';
    popupEl.style.bottom = `calc(100% + ${gap}px)`;
    if (maxHeight > 0) {
      popupEl.style.maxHeight = `${Math.max(88, Math.floor(Math.min(maxHeight, spaceAbove)))}px`;
    }
  } else {
    popupEl.style.top = `calc(100% + ${gap}px)`;
    popupEl.style.bottom = 'auto';
    if (maxHeight > 0) {
      popupEl.style.maxHeight = `${Math.max(88, Math.floor(Math.min(maxHeight, spaceBelow)))}px`;
    }
  }
}

/**
 * 为挂载在定位宿主 (`hostEl`, `position: relative`) 内、锚定到任意后代触发器 (`anchorEl`)
 * 的共享浮动菜单执行 ShadowRoot 安全边界检测、左右对齐翻转与上下空间自适应定位。
 *
 * @param {HTMLElement} hostEl 定位宿主容器 (`position: relative`)
 * @param {HTMLElement} anchorEl 任意后代触发元素
 * @param {HTMLElement} popupEl 浮层节点 (`position: absolute`)
 * @param {{ margin?: number, gap?: number, maxHeight?: number, maxWidth?: number, minFlipSpace?: number, align?: 'left'|'right'|'center'|'host-left', pointerX?: number|null, preferAbove?: boolean }} [opts]
 */
export function positionFloatingPopup(
  hostEl,
  anchorEl,
  popupEl,
  {
    margin = 6,
    gap = 4,
    maxHeight = 256,
    maxWidth = 0,
    minFlipSpace = 140,
    align = 'left',
    pointerX = null,
    preferAbove = false,
  } = {}
) {
  if (!hostEl || !anchorEl || !popupEl || !popupEl.style) return;
  if (popupEl.hasAttribute?.('hidden')) return;

  const hostRect = hostEl.getBoundingClientRect?.();
  const anchorRect = anchorEl.getBoundingClientRect?.();
  if (
    !hostRect ||
    !anchorRect ||
    !(anchorRect.width > 0 && anchorRect.height > 0)
  ) {
    return;
  }

  const bound = resolvePopupBoundaryRect(hostEl) || hostRect;
  if (!bound || !(bound.width > 0 && bound.height > 0)) return;

  popupEl.style.left = '';
  popupEl.style.right = 'auto';
  popupEl.style.top = '';
  popupEl.style.bottom = 'auto';
  popupEl.style.minWidth = '';
  popupEl.style.maxWidth = '';
  popupEl.style.maxHeight = '';

  const availWidth = Math.max(120, Math.floor(bound.width - margin * 2));
  let cssMaxW = NaN;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const rawMaxW = window.getComputedStyle(popupEl)?.maxWidth;
    if (rawMaxW && rawMaxW !== 'none') {
      cssMaxW = Number.parseFloat(rawMaxW);
    }
  }
  let effectiveMaxW =
    Number.isFinite(cssMaxW) && cssMaxW > 0
      ? Math.max(120, Math.min(availWidth, Math.floor(cssMaxW)))
      : availWidth;
  if (Number.isFinite(maxWidth) && maxWidth > 0) {
    effectiveMaxW = Math.max(120, Math.min(effectiveMaxW, Math.floor(maxWidth)));
  }
  popupEl.style.maxWidth = `${effectiveMaxW}px`;

  const rawRect = popupEl.getBoundingClientRect?.();
  const naturalW = Math.max(
    Number(popupEl.offsetWidth || 0),
    Math.ceil(Number(rawRect?.width || 0))
  );
  if (naturalW > effectiveMaxW) {
    popupEl.style.minWidth = '0px';
  }
  const popupW = Math.min(effectiveMaxW, naturalW > 0 ? naturalW : 210);

  const safeLeft = bound.left + margin;
  const safeRight = bound.right - margin;
  const hasPointerX = pointerX !== null && Number.isFinite(Number(pointerX));
  let targetLeft;
  if (hasPointerX) {
    const clampedX = Math.max(anchorRect.left, Math.min(anchorRect.right, Number(pointerX)));
    targetLeft = clampedX - popupW / 2;
  } else {
    targetLeft =
      align === 'host-left'
        ? safeLeft
        : align === 'right'
          ? anchorRect.right - popupW
          : align === 'center'
            ? anchorRect.left + (anchorRect.width - popupW) / 2
            : anchorRect.left;
  }

  if (targetLeft + popupW > safeRight) {
    const rightAligned = hasPointerX ? safeRight - popupW : anchorRect.right - popupW;
    targetLeft = rightAligned >= safeLeft ? rightAligned : Math.max(safeLeft, safeRight - popupW);
  }
  if (targetLeft < safeLeft) {
    targetLeft = safeLeft;
  }
  popupEl.style.left = `${Math.round(targetLeft - hostRect.left)}px`;

  const spaceBelow = Math.max(0, bound.bottom - anchorRect.bottom - gap - margin);
  const spaceAbove = Math.max(0, anchorRect.top - bound.top - gap - margin);
  const naturalH = Math.max(
    Number(popupEl.scrollHeight || 0),
    Number(popupEl.offsetHeight || 0),
    Math.ceil(Number(rawRect?.height || 0))
  );
  const desiredH = maxHeight > 0 ? Math.min(maxHeight, naturalH || maxHeight) : naturalH || 240;
  const shouldOpenAbove = preferAbove
    ? spaceAbove >= desiredH || (spaceBelow < desiredH && spaceAbove >= spaceBelow)
    : spaceBelow < Math.min(desiredH, minFlipSpace) && spaceAbove > spaceBelow;

  patchClasses(popupEl, { 'is-above': shouldOpenAbove });
  const chosenSpace = shouldOpenAbove ? spaceAbove : spaceBelow;
  const clampBySpace = maxHeight > 0 || (preferAbove && naturalH > chosenSpace);
  const capH = maxHeight > 0 ? Math.min(maxHeight, chosenSpace) : chosenSpace;
  const allowedH = clampBySpace
    ? Math.max(Math.min(72, Math.floor(chosenSpace)), Math.floor(capH))
    : desiredH;
  if (clampBySpace && allowedH > 0) {
    popupEl.style.maxHeight = `${allowedH}px`;
  }
  const finalH = Math.min(allowedH > 0 ? allowedH : desiredH, naturalH > 0 ? naturalH : desiredH);
  const targetTop = shouldOpenAbove
    ? Math.max(bound.top + margin, anchorRect.top - gap - finalH)
    : anchorRect.bottom + gap;
  popupEl.style.top = `${Math.round(targetTop - hostRect.top)}px`;
}

