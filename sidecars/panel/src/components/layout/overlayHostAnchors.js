/**
 * @fileoverview Host IDE/Desktop titlebar & composer button anchor discovery,
 * 4-stage responsive capsule hysteresis, and shared ShadowRoot CSSStyleSheet mounting
 * extracted from WindowOverlayShell.js.
 */

import {
  readInjectedWindowBridge,
  resolveClientEffectiveOverlayMountMode,
} from '../../../shared/window-bridge-protocol.mjs';
import { extractHostRouteCascadeId } from '../../core/hostRoute.js';
import { telemetryStore } from '../../store/telemetryState.js';

export const CAPSULE_HOST_ID = 'ag-usage-monitor-capsule';
export const PORTAL_HOST_ID = 'ag-usage-monitor-portal';
export const OVERLAY_HOST_ATTR = 'data-ag-overlay-host';

export function isOverlayHostNode(node, capsuleNode = null, portalNode = null) {
  if (!node) return false;
  if (node === capsuleNode || node === portalNode) return true;
  if (node.id === CAPSULE_HOST_ID || node.id === PORTAL_HOST_ID) return true;
  if (node.getAttribute?.(OVERLAY_HOST_ATTR) === '1') return true;
  const cls = String(node.className || '');
  return cls.includes('wm-zone-satellite');
}

function isInsideOverlayHost(node, capsuleNode = null, portalNode = null) {
  if (!node) return false;
  if (isOverlayHostNode(node, capsuleNode, portalNode)) return true;
  if (capsuleNode?.contains?.(node) || portalNode?.contains?.(node)) return true;
  if (typeof node.closest === 'function') {
    try {
      if (node.closest(`[${OVERLAY_HOST_ATTR}="1"], .wm-zone-satellite`)) return true;
    } catch {
      // ignore selector error in minimal mock DOM
    }
  }
  let cur = node.parentElement || node.parentNode;
  while (cur) {
    if (isOverlayHostNode(cur, capsuleNode, portalNode)) return true;
    cur = cur.parentElement || cur.parentNode;
  }
  return false;
}

const CONTENT_AWARE_HYSTERESIS_PX = 14;
const CONTENT_AWARE_SAFETY_PX = 6;

function normalizeCapsuleLayoutStateInput(currentState) {
  if (currentState && typeof currentState === 'object') {
    const mode = String(currentState.mode || 'wide');
    const rawMax = Number(currentState.maxSlots);
    return {
      mode:
        mode === 'compact' || mode === 'minimal' || mode === 'ring-only'
          ? mode
          : 'wide',
      maxSlots: Number.isFinite(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : null,
    };
  }
  const mode = String(currentState || 'wide');
  return {
    mode:
      mode === 'compact' || mode === 'minimal' || mode === 'ring-only'
        ? mode
        : 'wide',
    maxSlots: mode === 'compact' ? 2 : null,
  };
}

/**
 * 带迟滞区间（Hysteresis）的四阶段胶囊响应式宽度计算，支持两种输入模式：
 * 1. **真实/样式感知渐进折叠**（提供 `slotWidths`）：根据多会话按钮、各槽位真实渲染宽度或精简样式估算宽度，
 *    精确计算 `wide`、逐槽递减 `compact`（`maxSlots = N-1..2`）、`minimal`、`ring-only` 的切换阈值，
 *    避免精简/圆环样式在底栏仍有大量空余时过早折叠，同时避免一次隐藏多个尾部槽位。
 * 2. **传统固定预算回退**（未提供 `slotWidths`）：保持既有 3..5 槽固定像素阈值与迟滞兼容契约。
 *
 * @param {number} availWidth
 * @param {'wide'|'compact'|'minimal'|'ring-only'|{ mode: 'wide'|'compact'|'minimal'|'ring-only', maxSlots?: number | null }} currentState
 * @param {{
 *   showMulti?: boolean,
 *   hasUpdate?: boolean,
 *   slotCount?: number,
 *   slotWidths?: number[],
 *   multiWidth?: number,
 *   multiMinimalWidth?: number,
 *   updateWidth?: number,
 *   updateMinimalWidth?: number,
 *   capsulePadWidth?: number,
 *   sepStride?: number,
 *   hostGap?: number,
 * }} [options]
 * @returns {{ mode: 'wide'|'compact'|'minimal'|'ring-only', maxSlots: number | null }}
 */
export function computeCapsuleLayoutState(availWidth, currentState = 'wide', options = undefined) {
  if (availWidth == null || Number.isNaN(availWidth)) {
    return { mode: 'wide', maxSlots: null };
  }
  const cur = normalizeCapsuleLayoutStateInput(currentState);
  const showMulti = options?.showMulti !== false;
  const hasUpdate = Boolean(options?.hasUpdate);

  const rawSlotWidths = Array.isArray(options?.slotWidths)
    ? options.slotWidths.map((w) => Number(w)).filter((w) => Number.isFinite(w) && w > 0)
    : [];

  if (rawSlotWidths.length > 0) {
    const slotCount = rawSlotWidths.length;
    const hostGap = Number.isFinite(Number(options?.hostGap)) ? Math.max(0, Number(options.hostGap)) : 4;
    const capsulePadWidth = Number.isFinite(Number(options?.capsulePadWidth))
      ? Math.max(0, Number(options.capsulePadWidth))
      : 16;
    const sepStride = Number.isFinite(Number(options?.sepStride))
      ? Math.max(0, Number(options.sepStride))
      : 13;
    const multiFull = showMulti
      ? (Number.isFinite(Number(options?.multiWidth)) && Number(options.multiWidth) > 0
          ? Number(options.multiWidth)
          : 72) + hostGap
      : 0;
    const multiMin = showMulti
      ? Math.min(
          multiFull,
          (Number.isFinite(Number(options?.multiMinimalWidth)) && Number(options.multiMinimalWidth) > 0
            ? Number(options.multiMinimalWidth)
            : 26) + hostGap
        )
      : 0;
    const updateFull = hasUpdate
      ? (Number.isFinite(Number(options?.updateWidth)) && Number(options.updateWidth) > 0
          ? Number(options.updateWidth)
          : 52) + hostGap
      : 0;
    const updateMin = hasUpdate
      ? Math.min(
          updateFull,
          (Number.isFinite(Number(options?.updateMinimalWidth)) && Number(options.updateMinimalWidth) > 0
            ? Number(options.updateMinimalWidth)
            : 20) + hostGap
        )
      : 0;

    const prefixSums = [0];
    for (let i = 0; i < slotCount; i += 1) {
      prefixSums.push(prefixSums[i] + rawSlotWidths[i]);
    }
    const capsuleNeedForSlots = (k) =>
      capsulePadWidth + prefixSums[k] + Math.max(0, k - 1) * sepStride;
    const fullNeedForSlots = (k) =>
      Math.ceil(multiFull + capsuleNeedForSlots(k) + updateFull + CONTENT_AWARE_SAFETY_PX);
    const minimalNeed = Math.ceil(
      multiMin + capsuleNeedForSlots(1) + updateMin + CONTENT_AWARE_SAFETY_PX
    );

    const tiers = [{ mode: 'ring-only', maxSlots: 1, keep: -Infinity }];
    const wideKeep = fullNeedForSlots(slotCount);
    const hasDistinctMinimal = slotCount > 1 || minimalNeed < wideKeep;
    if (hasDistinctMinimal) {
      tiers.push({ mode: 'minimal', maxSlots: 1, keep: minimalNeed });
    }
    if (slotCount >= 3) {
      for (let k = 2; k <= slotCount - 1; k += 1) {
        const prevKeep = tiers[tiers.length - 1].keep;
        tiers.push({
          mode: 'compact',
          maxSlots: k,
          keep: Math.max(prevKeep, fullNeedForSlots(k)),
        });
      }
    }
    tiers.push({
      mode: 'wide',
      maxSlots: null,
      keep: Math.max(tiers[tiers.length - 1].keep, wideKeep),
    });

    let currentIdx = tiers.length - 1;
    if (cur.mode === 'ring-only') {
      currentIdx = 0;
    } else if (cur.mode === 'minimal') {
      const minIdx = tiers.findIndex((t) => t.mode === 'minimal');
      currentIdx = minIdx >= 0 ? minIdx : 0;
    } else if (cur.mode === 'compact') {
      if (slotCount <= 2) {
        currentIdx = tiers.length - 1;
      } else {
        const clampedMax = Math.max(2, Math.min(slotCount - 1, cur.maxSlots || 2));
        const cmpIdx = tiers.findIndex((t) => t.mode === 'compact' && t.maxSlots === clampedMax);
        currentIdx = cmpIdx >= 0 ? cmpIdx : tiers.length - 1;
      }
    }

    let highestFitIdx = 0;
    for (let i = tiers.length - 1; i >= 0; i -= 1) {
      if (availWidth >= tiers[i].keep) {
        highestFitIdx = i;
        break;
      }
    }
    if (highestFitIdx < currentIdx) {
      const picked = tiers[highestFitIdx];
      return { mode: picked.mode, maxSlots: picked.maxSlots };
    }

    let targetIdx = currentIdx;
    for (let j = tiers.length - 1; j > currentIdx; j -= 1) {
      if (availWidth >= tiers[j].keep + CONTENT_AWARE_HYSTERESIS_PX) {
        targetIdx = j;
        break;
      }
    }
    const picked = tiers[targetIdx];
    return { mode: picked.mode, maxSlots: picked.maxSlots };
  }

  const updateReserve = hasUpdate ? 52 : 0;
  const slotCount = Number(options?.slotCount || 3);
  const extraSlotWidth = slotCount > 3 ? (slotCount - 3) * 58 : 0;
  const wideKeep = 256 + extraSlotWidth;
  const wideEnter = 272 + extraSlotWidth;
  const baseEffWidth = showMulti ? availWidth : availWidth + 76;
  const effWidth = baseEffWidth - updateReserve;
  let nextMode = 'wide';
  if (cur.mode === 'wide') {
    if (baseEffWidth < 78) nextMode = 'ring-only';
    else if (effWidth < 196) nextMode = 'minimal';
    else if (effWidth < wideKeep) nextMode = 'compact';
    else nextMode = 'wide';
  } else if (cur.mode === 'compact') {
    if (effWidth >= wideEnter) nextMode = 'wide';
    else if (baseEffWidth < 78) nextMode = 'ring-only';
    else if (effWidth < 196) nextMode = 'minimal';
    else nextMode = 'compact';
  } else if (cur.mode === 'minimal') {
    if (effWidth >= wideEnter) nextMode = 'wide';
    else if (effWidth >= 212) nextMode = 'compact';
    else if (baseEffWidth < 78) nextMode = 'ring-only';
    else nextMode = 'minimal';
  } else {
    if (effWidth >= wideEnter) nextMode = 'wide';
    else if (effWidth >= 212) nextMode = 'compact';
    else if (baseEffWidth >= 92) nextMode = 'minimal';
    else nextMode = 'ring-only';
  }
  return {
    mode: nextMode,
    maxSlots: nextMode === 'compact' ? 2 : nextMode === 'wide' ? null : 1,
  };
}

/**
 * 兼容旧调用方的四阶段响应式宽度模式计算。
 *
 * @param {number} availWidth
 * @param {'wide'|'compact'|'minimal'|'ring-only'} currentMode
 * @param {{ showMulti?: boolean, hasUpdate?: boolean, slotCount?: number, slotWidths?: number[] }} [options]
 * @returns {'wide'|'compact'|'minimal'|'ring-only'}
 */
export function computeCapsuleLayoutMode(availWidth, currentMode = 'wide', options = undefined) {
  return computeCapsuleLayoutState(availWidth, currentMode, options).mode;
}

function queryScopedChild(root, scopedSelector, fallbackSelector) {
  if (!root || typeof root.querySelector !== 'function') return null;
  try {
    const direct = root.querySelector(scopedSelector);
    if (direct) return direct;
  } catch (error) {
    if (!(error instanceof SyntaxError) && error?.name !== 'SyntaxError') throw error;
  }
  return root.querySelector(fallbackSelector);
}

function findIdeWorkbenchTitlebar() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return null;
  }
  const workbench = document.querySelector('.monaco-workbench');
  if (!workbench?.querySelector) return null;
  const partTitlebar = workbench.querySelector('.part.titlebar');
  if (!partTitlebar?.querySelector) return null;
  if (partTitlebar.getBoundingClientRect) {
    const pr = partTitlebar.getBoundingClientRect();
    if (pr.width <= 0 || pr.height <= 0) return null;
  }
  const container = queryScopedChild(partTitlebar, ':scope > .titlebar-container', '.titlebar-container');
  const rightGroup = queryScopedChild(container, ':scope > .titlebar-right', '.titlebar-right');
  if (!container || !rightGroup) return null;
  const actionToolbar = queryScopedChild(
    rightGroup,
    ':scope > .action-toolbar-container',
    '.action-toolbar-container'
  );
  return {
    kind: 'ide-titlebar',
    workbench,
    titlebar: container,
    targetContainer: rightGroup,
    actionToolbar,
  };
}

function findHostTitlebar() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return null;
  }
  const tb = document.querySelector('[class*="@container/titlebar"]');
  if (tb?.getBoundingClientRect) {
    const r = tb.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
  }
  return tb;
}

const COMPOSER_EXCLUDED_ANCESTOR_SELECTOR =
  '.part.titlebar, .part.statusbar, .quick-input-widget, .suggest-widget, .find-widget, .scm-editor, .search-view, [class*="@container/titlebar"]';
const COMPOSER_MODEL_LABEL_RE =
  /\b(?:gemini|claude|gpt|argon|carbon|neon|hydrogen|helix|flash|sonnet|opus|haiku|orchestrator|llama|deepseek|qwen|mistral|model_placeholder|placeholder_m\d+|o[134](?:-\w+)?)\b/i;
const COMPOSER_MODEL_ATTR_RE =
  /\bmodel[-_\s]?(?:select|picker|switch|selector|menu|name|selector-trigger)\b|选择模型|切换模型/i;
const COMPOSER_MODE_EXACT_RE = /^(?:auto|自动|极速)$/i;
const COMPOSER_MODE_TEXT_RE =
  /^(?:auto|ask|manual|supervised|autonomous|always\s*allow|turbo|safe|yolo|plan|planning|act|review|confirm|normal|fast|自动|极速|超级|全自动|询问|始终询问|手动|始终允许|受控|安全|审批|规划|快速)(?:\s*(?:mode|模式))?$/i;
const COMPOSER_MODE_ATTR_RE =
  /\b(?:auto(?:nomy|matic)?|execution[-_]?mode|agent[-_]?mode|permission|permissions-selector|approval|hitl|policy|mode[-_]?selector|mode[-_]?picker)\b|自动|执行模式|权限模式|审批/i;
const COMPOSER_ADD_ATTR_RE =
  /\b(?:add[-_\s]?(?:context|attachment|file)|attach|context[-_]?add)\b|添加|附件/i;
const COMPOSER_CONTEXT_ATTR_RE =
  /\b(?:context[-_]?usage|context[-_]?indicator|context[-_]?window)\b|上下文/i;
const COMPOSER_VOICE_ATTR_RE =
  /\b(?:voice[-_]?start|voice[-_]?memo|dictat|speech|microphone|mic)\b|语音|麦克风|录制/i;
const COMPOSER_SEND_ATTR_RE =
  /\b(?:input[-_]?cancel|send[-_]?button|submit[-_]?button|stop[-_]?button|composer[-_]?send)\b|发送|停止|取消/i;
const COMPOSER_ICON_FONT_CLASS_RE =
  /\b(?:codicon|material-symbols(?:-\w+)?|material-icons(?:-\w+)?|lucide(?:-\w+)?)\b/i;

function querySimpleSelectorList(root, selectors) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  const seen = new Set();
  const out = [];
  for (const sel of selectors) {
    let list = [];
    list = root.querySelectorAll(sel) || [];
    for (const item of list) {
      if (item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function extractVisibleButtonText(node, isRoot = true) {
  if (!node) return '';
  const tag = String(node.tagName || node.nodeName || '').toLowerCase();
  if (tag === 'svg' || tag === 'style' || tag === 'script') return '';
  if (!isRoot) {
    if (node.getAttribute?.('aria-hidden') === 'true') return '';
    const cls = String(node.className || '');
    if (cls && COMPOSER_ICON_FONT_CLASS_RE.test(cls)) return '';
  }
  if (tag === '#text' || node.nodeType === 3) {
    return String(node.nodeValue ?? node.textContent ?? '');
  }
  const childNodes = node.childNodes || node.children;
  if (!childNodes || childNodes.length === 0) {
    return String(node.textContent || '');
  }
  let acc = '';
  for (const ch of childNodes) {
    acc += ` ${extractVisibleButtonText(ch, false)}`;
  }
  return acc;
}

function cleanComposerButtonText(btn) {
  const raw = extractVisibleButtonText(btn, true)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  return raw.replace(/^[⌃⌄▾▴∨∧^<>›‹+\s]+|[⌃⌄▾▴∨∧^<>›‹\s]+$/g, '').trim();
}

function isComposerModelButtonItem(item) {
  if (!item) return false;
  if (item.testId === 'model-selector-trigger') return true;
  if (item.cleanText && COMPOSER_MODEL_LABEL_RE.test(item.cleanText)) return true;
  if (item.attrText && COMPOSER_MODEL_ATTR_RE.test(item.attrText)) return true;
  return false;
}

function isComposerModeButtonItem(item) {
  if (!item || isComposerModelButtonItem(item)) return false;
  if (item.testId === 'permissions-selector-trigger') return true;
  if (COMPOSER_MODE_EXACT_RE.test(item.cleanText || '')) return true;
  if (item.cleanText && COMPOSER_MODE_TEXT_RE.test(item.cleanText)) return true;
  if (item.attrText && COMPOSER_MODE_ATTR_RE.test(item.attrText)) return true;
  return false;
}

function isComposerAddButtonItem(item) {
  if (!item || isComposerModelButtonItem(item) || isComposerModeButtonItem(item)) return false;
  if (item.cleanText === '+') return true;
  if (item.attrText && COMPOSER_ADD_ATTR_RE.test(item.attrText)) return true;
  return false;
}

function isComposerContextIndicatorItem(item) {
  if (!item || isComposerModelButtonItem(item) || isComposerModeButtonItem(item)) return false;
  if (item.testId === 'context-usage-indicator') return true;
  if (item.attrText && COMPOSER_CONTEXT_ATTR_RE.test(item.attrText)) return true;
  return false;
}

function isComposerVoiceButtonItem(item) {
  if (!item) return false;
  if (item.testId === 'voice-start-button') return true;
  if (item.attrText && COMPOSER_VOICE_ATTR_RE.test(item.attrText)) return true;
  return false;
}

function isComposerSendOrCancelItem(item) {
  if (!item) return false;
  if (item.testId === 'input-cancel-button') return true;
  if (item.attrText && COMPOSER_SEND_ATTR_RE.test(item.attrText)) return true;
  return false;
}

function hasExcludedComposerAncestor(el) {
  if (!el) return false;
  if (typeof el.closest === 'function') {
    try {
      if (el.closest(COMPOSER_EXCLUDED_ANCESTOR_SELECTOR)) return true;
    } catch (error) {
      if (!(error instanceof SyntaxError) && error?.name !== 'SyntaxError') throw error;
    }
  }
  let cur = el.parentElement || el.parentNode;
  while (cur) {
    const cls = String(cur.className || '');
    if (
      cls.includes('@container/titlebar') ||
      cls.includes('quick-input-widget') ||
      cls.includes('suggest-widget') ||
      cls.includes('find-widget') ||
      cls.includes('scm-editor') ||
      cls.includes('search-view') ||
      (cls.includes('part') && (cls.includes('titlebar') || cls.includes('statusbar')))
    ) {
      return true;
    }
    cur = cur.parentElement || cur.parentNode;
  }
  return false;
}

function isNodeHiddenByStyle(el) {
  if (!el) return true;
  if (el.hasAttribute?.('hidden') || el.getAttribute?.('aria-hidden') === 'true') return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const cs = window.getComputedStyle(el);
    if (cs?.display === 'none' || cs?.visibility === 'hidden') return true;
  }
  return false;
}

function getInFlowHostChildren(container, capsuleNode, portalNode) {
  const rawChildren = container?.children || [];
  const out = [];
  for (const ch of rawChildren) {
    if (!ch || isOverlayHostNode(ch, capsuleNode, portalNode)) continue;
    if (ch.hasAttribute?.('hidden')) continue;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const cs = window.getComputedStyle(ch);
      if (cs?.display === 'none') continue;
      if (cs?.position === 'absolute' || cs?.position === 'fixed') continue;
    }
    out.push(ch);
  }
  return out;
}

function isHorizontalFlexContainer(el) {
  if (!el) return false;
  const cls = String(el.className || '');
  if (/\b(?:inline-)?flex\b/.test(cls) && !/\bflex-col\b/.test(cls)) return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const cs = window.getComputedStyle(el);
    const disp = String(cs?.display || '');
    const dir = String(cs?.flexDirection || 'row');
    if (disp.includes('flex') && !dir.startsWith('column')) return true;
  }
  return false;
}

function isSpaceDistributedFlexContainer(el) {
  if (!el) return false;
  const cls = String(el.className || '');
  if (/\bjustify-(?:between|around|evenly)\b/.test(cls)) return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const jc = String(window.getComputedStyle(el)?.justifyContent || '');
    if (jc.includes('space-between') || jc.includes('space-around') || jc.includes('space-evenly')) {
      return true;
    }
  }
  return false;
}

function buildComposerDockDescriptor(autoBtn, composerCard, bottomRowBtns, capsuleNode, portalNode, patchedNode) {
  if (!autoBtn || !composerCard) return null;
  let item = autoBtn;
  while (
    (item.parentElement || item.parentNode) &&
    (item.parentElement || item.parentNode) !== composerCard &&
    (item.parentElement || item.parentNode) !== document.body
  ) {
    const parent = item.parentElement || item.parentNode;
    const hostSiblings = getInFlowHostChildren(parent, capsuleNode, portalNode);
    if (hostSiblings.length >= 2) break;
    const grandParent = parent.parentElement || parent.parentNode;
    const parentCls = String(parent.className || '');
    const parentInlineMl = String(parent.style?.marginLeft || '').trim();
    const isSingleClusterInSplitRow =
      !/\b(?:relative|ml-auto|ms-auto)\b/.test(parentCls) &&
      parentInlineMl !== 'auto' &&
      isHorizontalFlexContainer(parent) &&
      grandParent &&
      isSpaceDistributedFlexContainer(grandParent) &&
      getInFlowHostChildren(grandParent, capsuleNode, portalNode).length >= 2;
    if (isSingleClusterInSplitRow) {
      break;
    }
    item = parent;
  }

  const anchorNode = item;
  const targetContainer = anchorNode.parentElement || anchorNode.parentNode;
  if (!targetContainer) return null;

  const hostChildren = getInFlowHostChildren(targetContainer, capsuleNode, portalNode);
  const anchorIdx = hostChildren.indexOf(anchorNode);
  const isFirstHostChild = anchorIdx <= 0;

  let needsAutoMarginTransfer = false;
  let patchMarginNode = null;

  if (!isFirstHostChild) {
    const cls = String(anchorNode.className || '');
    const inlineMl = String(anchorNode.style?.marginLeft || '').trim();
    let computedLargeMl = false;
    if (
      patchedNode !== anchorNode &&
      typeof window !== 'undefined' &&
      typeof window.getComputedStyle === 'function'
    ) {
      const mlPx = parseFloat(window.getComputedStyle(anchorNode)?.marginLeft) || 0;
      const prevSib = hostChildren[anchorIdx - 1];
      const aRect = anchorNode.getBoundingClientRect?.();
      const pRect = prevSib?.getBoundingClientRect?.();
      if (mlPx > 24 && aRect && pRect && aRect.left - pRect.right >= mlPx - 6) {
        computedLargeMl = true;
      }
    }

    if (
      /\b(?:ml-auto|ms-auto)\b/.test(cls) ||
      inlineMl === 'auto' ||
      patchedNode === anchorNode ||
      computedLargeMl
    ) {
      needsAutoMarginTransfer = true;
      patchMarginNode = anchorNode;
    } else if (isSpaceDistributedFlexContainer(targetContainer)) {
      needsAutoMarginTransfer = true;
    }
  }

  const autoRect = anchorNode.getBoundingClientRect?.() || autoBtn.getBoundingClientRect?.();
  let leftClusterRightEdge = 0;
  if (autoRect && Array.isArray(bottomRowBtns)) {
    for (const entry of bottomRowBtns) {
      if (entry.btn === autoBtn || anchorNode.contains?.(entry.btn)) continue;
      if (entry.rect.left < autoRect.left - 2 && entry.rect.right <= autoRect.left + 4) {
        if (entry.rect.right > leftClusterRightEdge) {
          leftClusterRightEdge = entry.rect.right;
        }
      }
    }
  }

  return {
    kind: 'composer',
    workbench: null,
    titlebar: composerCard,
    targetContainer,
    actionToolbar: patchMarginNode,
    anchorNode,
    needsAutoMarginTransfer,
    leftClusterRightEdge,
  };
}

function buildComposerRightEndDockDescriptor(
  leftAnchorBtn,
  composerCard,
  bottomRowBtns,
  capsuleNode,
  portalNode
) {
  if (!leftAnchorBtn || !composerCard) return null;
  const cardRect = composerCard.getBoundingClientRect?.();
  const minRowWidth = cardRect && cardRect.width > 0 ? cardRect.width * 0.65 : 180;
  let toolbarRow = null;
  let cur = leftAnchorBtn.parentElement || leftAnchorBtn.parentNode;
  for (let d = 0; d < 8 && cur && cur !== composerCard && cur !== document.body; d += 1) {
    const r = cur.getBoundingClientRect?.();
    if (r && r.width >= minRowWidth && r.height > 0 && r.height <= 60 && isHorizontalFlexContainer(cur)) {
      toolbarRow = cur;
      break;
    }
    cur = cur.parentElement || cur.parentNode;
  }
  if (!toolbarRow) {
    const p = leftAnchorBtn.parentElement || leftAnchorBtn.parentNode;
    if (!p || !isHorizontalFlexContainer(p)) return null;
    toolbarRow = p;
  }

  let leftClusterRightEdge = 0;
  if (Array.isArray(bottomRowBtns)) {
    for (const entry of bottomRowBtns) {
      if (entry?.rect?.right > leftClusterRightEdge) {
        leftClusterRightEdge = entry.rect.right;
      }
    }
  }

  const rowChildren = getInFlowHostChildren(toolbarRow, capsuleNode, portalNode);
  const lastChild = rowChildren.length >= 2 ? rowChildren[rowChildren.length - 1] : null;
  if (
    lastChild &&
    !lastChild.contains?.(leftAnchorBtn) &&
    isHorizontalFlexContainer(lastChild) &&
    getInFlowHostChildren(lastChild, capsuleNode, portalNode).length === 0
  ) {
    return {
      kind: 'composer',
      workbench: null,
      titlebar: composerCard,
      targetContainer: lastChild,
      actionToolbar: null,
      anchorNode: null,
      needsAutoMarginTransfer: false,
      leftClusterRightEdge,
    };
  }

  return {
    kind: 'composer',
    workbench: null,
    titlebar: composerCard,
    targetContainer: toolbarRow,
    actionToolbar: null,
    anchorNode: null,
    needsAutoMarginTransfer: true,
    leftClusterRightEdge,
  };
}

function collectComposerBottomButtons(container, editorEl, editorRect, capsuleNode, portalNode) {
  const rawBtns = querySimpleSelectorList(container, ['button', '[role="button"]', '[aria-haspopup]']);
  const hostBtns = [];
  for (const btn of rawBtns) {
    if (!btn || btn === editorEl || editorEl?.contains?.(btn)) continue;
    if (editorEl && btn.contains?.(editorEl)) continue;
    if (isInsideOverlayHost(btn, capsuleNode, portalNode)) {
      continue;
    }
    if (isNodeHiddenByStyle(btn)) continue;
    // 仅排除嵌套在真实紧凑按钮内部的图标/子触发器，避免外层卡片级 role="button" 误杀工具栏按钮
    let nestedInBtn = false;
    let p = btn.parentElement || btn.parentNode;
    while (p && p !== container) {
      const pTag = String(p.tagName || '').toLowerCase();
      if (pTag === 'button') {
        nestedInBtn = true;
        break;
      }
      if (
        (p.getAttribute?.('role') === 'button' || p.hasAttribute?.('aria-haspopup')) &&
        !(editorEl && p.contains?.(editorEl))
      ) {
        const pr = p.getBoundingClientRect?.();
        if (pr && pr.height > 0 && pr.height <= 48 && pr.width > 0 && pr.width <= 360) {
          nestedInBtn = true;
          break;
        }
      }
      p = p.parentElement || p.parentNode;
    }
    if (nestedInBtn) continue;

    const br = btn.getBoundingClientRect?.();
    if (!br || br.width <= 0 || br.height <= 0 || br.height > 48) continue;
    const centerY = (br.top + br.bottom) / 2;
    if (editorRect && centerY < editorRect.top - 4) continue;
    hostBtns.push({
      btn,
      rect: br,
      centerY,
      centerX: (br.left + br.right) / 2,
      testId: String(btn.getAttribute?.('data-testid') || '').trim(),
      cleanText: cleanComposerButtonText(btn),
      attrText: `${btn.getAttribute?.('data-testid') || ''} ${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''}`.trim(),
    });
  }
  if (hostBtns.length === 0) return [];
  let maxCenterY = -Infinity;
  for (const item of hostBtns) {
    if (item.centerY > maxCenterY) maxCenterY = item.centerY;
  }
  const bottomBand = hostBtns.filter((item) => Math.abs(item.centerY - maxCenterY) <= 22);
  bottomBand.sort((a, b) => a.rect.left - b.rect.left);
  return bottomBand;
}

function pickAutoButtonFromRow(bottomRowBtns, containerRect, options = undefined) {
  if (!Array.isArray(bottomRowBtns) || bottomRowBtns.length === 0) return null;
  const requireModelForFallback = Boolean(options?.requireModelForFallback);
  const rightSplitX = containerRect ? containerRect.left + containerRect.width * 0.35 : 0;
  const rightFirst = [
    ...bottomRowBtns.filter((b) => b.centerX >= rightSplitX),
    ...bottomRowBtns.filter((b) => b.centerX < rightSplitX),
  ];

  // Tier 1: 精确权限选择器 testid 或精确 Auto / 自动 / 极速 匹配
  for (const item of rightFirst) {
    if (item.testId === 'permissions-selector-trigger' || COMPOSER_MODE_EXACT_RE.test(item.cleanText)) {
      return { btn: item.btn, tier: 1 };
    }
  }

  // Tier 2: 执行/权限模式文案或无障碍语义属性匹配（排除模型选择器按钮）
  for (const item of rightFirst) {
    if (isComposerModelButtonItem(item)) continue;
    if (
      (item.cleanText && COMPOSER_MODE_TEXT_RE.test(item.cleanText)) ||
      (item.attrText && COMPOSER_MODE_ATTR_RE.test(item.attrText))
    ) {
      return { btn: item.btn, tier: 2 };
    }
  }

  const hasModelBtn = bottomRowBtns.some(isComposerModelButtonItem);

  // Tier 3: 几何右簇首按钮兜底（适配 Antigravity IDE 无 Auto 按钮、右侧为发送/语音按钮的输入栏布局）
  if (bottomRowBtns.length >= 2 && (!requireModelForFallback || hasModelBtn)) {
    let maxGap = -Infinity;
    let splitIdx = -1;
    for (let i = 1; i < bottomRowBtns.length; i += 1) {
      const gap = bottomRowBtns[i].rect.left - bottomRowBtns[i - 1].rect.right;
      if (gap > maxGap) {
        maxGap = gap;
        splitIdx = i;
      }
    }
    if (splitIdx >= 1 && maxGap >= 16) {
      return { btn: bottomRowBtns[splitIdx].btn, tier: 3 };
    }
  }

  // Tier 4: 输入为空时若右侧发送按钮暂时隐藏、仅左侧存在模型选择器按钮，停靠至工具栏最右侧
  if (hasModelBtn && containerRect && containerRect.width >= 200) {
    const lastItem = bottomRowBtns[bottomRowBtns.length - 1];
    if (lastItem.rect.right <= containerRect.left + containerRect.width * 0.72) {
      return { btn: null, leftAnchorBtn: lastItem.btn, tier: 4 };
    }
  }

  return null;
}

function resolveComposerEditorRect(ed) {
  const er = ed?.getBoundingClientRect?.();
  if (er && er.width >= 80 && er.height >= 12) return er;
  let cur = ed;
  for (let d = 0; d < 6 && cur; d += 1) {
    if (String(cur.className || '').includes('monaco-editor')) {
      const mr = cur.getBoundingClientRect?.();
      if (mr && mr.width >= 80 && mr.height >= 12) return mr;
      break;
    }
    cur = cur.parentElement || cur.parentNode;
  }
  return er || null;
}

function findHostComposerContext(capsuleNode = null, portalNode = null, patchedNode = null) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return null;
  }
  const capEl = capsuleNode || document.getElementById?.(CAPSULE_HOST_ID) || null;
  const porEl = portalNode || document.getElementById?.(PORTAL_HOST_ID) || null;
  const activeRouteId = extractHostRouteCascadeId();

  // 1. 优先从活跃会话的输入框编辑器向上定位底部工具栏和 Auto / 右簇发送按钮
  const rawEditors = querySimpleSelectorList(document, [
    'textarea',
    '[contenteditable]',
    '[role="textbox"]',
    '[data-lexical-editor]',
    '.ProseMirror',
    '.monaco-editor',
  ]);
  const scoredEditors = [];
  for (const ed of rawEditors) {
    if (!ed || isInsideOverlayHost(ed, capEl, porEl)) continue;
    if (ed.hasAttribute?.('contenteditable')) {
      const ce = String(ed.getAttribute('contenteditable') || '').trim().toLowerCase();
      if (ce === 'false' && ed.getAttribute?.('role') !== 'textbox') continue;
    }
    if (isNodeHiddenByStyle(ed) || hasExcludedComposerAncestor(ed)) continue;
    const er = resolveComposerEditorRect(ed);
    if (!er || er.width < 100 || er.height < 12 || er.height > 540) continue;

    let score = Math.min(1200, er.width) + Math.max(0, er.bottom) * 0.2;
    if (activeRouteId) {
      let anc = ed.parentElement || ed.parentNode;
      while (anc) {
        const cid = anc.getAttribute?.('data-cascade-id');
        if (cid) {
          score += cid === activeRouteId ? 4000 : -2000;
          break;
        }
        anc = anc.parentElement || anc.parentNode;
      }
    }
    if (
      document.activeElement &&
      (ed === document.activeElement || ed.contains?.(document.activeElement))
    ) {
      score += 1000;
    }
    scoredEditors.push({ ed, rect: er, score });
  }
  scoredEditors.sort((a, b) => b.score - a.score);

  for (const { ed, rect: er } of scoredEditors) {
    const isMonacoCandidate = String(ed.className || '').includes('monaco-editor') ||
      String(ed.className || '').includes('inputarea');
    let tier3Candidate = null;
    let tier4Candidate = null;
    let cur = ed.parentElement || ed.parentNode;
    for (let depth = 0; depth < 18 && cur; depth += 1) {
      if (cur === document.body || cur === document.documentElement) break;
      const tag = String(cur.tagName || '').toLowerCase();
      if (tag === 'main' || String(cur.className || '').includes('monaco-workbench')) break;
      const cr = cur.getBoundingClientRect?.();
      if (cr && cr.height > 680) break;
      if (cr && cr.width >= 180 && cr.height > 0) {
        const bottomRowBtns = collectComposerBottomButtons(cur, ed, er, capEl, porEl);
        const picked = pickAutoButtonFromRow(bottomRowBtns, cr, {
          requireModelForFallback: isMonacoCandidate,
        });
        if (picked) {
          if (picked.tier <= 2) {
            const desc = buildComposerDockDescriptor(
              picked.btn,
              cur,
              bottomRowBtns,
              capEl,
              porEl,
              patchedNode
            );
            if (desc) return { composerCard: cur, bottomRowBtns, defaultRightDesc: desc, capEl, porEl };
          } else if (picked.tier === 3 && !tier3Candidate) {
            tier3Candidate = { btn: picked.btn, card: cur, bottomRowBtns };
          } else if (picked.tier === 4 && !tier4Candidate) {
            tier4Candidate = { leftAnchorBtn: picked.leftAnchorBtn, card: cur, bottomRowBtns };
          }
        }
      }
      cur = cur.parentElement || cur.parentNode;
    }
    if (tier3Candidate) {
      const desc = buildComposerDockDescriptor(
        tier3Candidate.btn,
        tier3Candidate.card,
        tier3Candidate.bottomRowBtns,
        capEl,
        porEl,
        patchedNode
      );
      if (desc) {
        return {
          composerCard: tier3Candidate.card,
          bottomRowBtns: tier3Candidate.bottomRowBtns,
          defaultRightDesc: desc,
          capEl,
          porEl,
        };
      }
    }
    if (tier4Candidate) {
      const desc = buildComposerRightEndDockDescriptor(
        tier4Candidate.leftAnchorBtn,
        tier4Candidate.card,
        tier4Candidate.bottomRowBtns,
        capEl,
        porEl
      );
      if (desc) {
        return {
          composerCard: tier4Candidate.card,
          bottomRowBtns: tier4Candidate.bottomRowBtns,
          defaultRightDesc: desc,
          capEl,
          porEl,
        };
      }
    }
  }

  // 2. 兜底路径：编辑器自定义封装或暂时只读时，直接扫描底部包含模型选择器或 Auto 按钮的输入工具栏
  const vh = Number(window.innerHeight || 800);
  const allBtns = querySimpleSelectorList(document, ['button', '[role="button"]', '[aria-haspopup]']);
  let modelToolbarFallback = null;
  for (const btn of allBtns) {
    if (!btn || isInsideOverlayHost(btn, capEl, porEl)) continue;
    if (isNodeHiddenByStyle(btn) || hasExcludedComposerAncestor(btn)) continue;
    const br = btn.getBoundingClientRect?.();
    if (!br || br.width <= 0 || br.height <= 0 || br.height > 48 || br.top < vh * 0.2) continue;
    const testId = String(btn.getAttribute?.('data-testid') || '').trim();
    const clean = cleanComposerButtonText(btn);
    const attr = `${testId} ${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''}`.trim();
    const itemProbe = { testId, cleanText: clean, attrText: attr };
    const isModeBtn = isComposerModeButtonItem(itemProbe);
    const isModelBtn = isComposerModelButtonItem(itemProbe);
    if (!isModeBtn && !isModelBtn) continue;

    let cur = btn.parentElement || btn.parentNode;
    for (let depth = 0; depth < 12 && cur; depth += 1) {
      if (cur === document.body || cur === document.documentElement) break;
      if (String(cur.className || '').includes('monaco-workbench')) break;
      const cr = cur.getBoundingClientRect?.();
      if (!cr || cr.height > 560) break;
      if (cr.width >= 200) {
        const rowBtns = collectComposerBottomButtons(cur, null, null, capEl, porEl);
        if (isModeBtn) {
          const hasModelSibling = rowBtns.some((b) => b.btn !== btn && isComposerModelButtonItem(b));
          if (hasModelSibling) {
            const desc = buildComposerDockDescriptor(btn, cur, rowBtns, capEl, porEl, patchedNode);
            if (desc) return { composerCard: cur, bottomRowBtns: rowBtns, defaultRightDesc: desc, capEl, porEl };
          }
        } else if (isModelBtn && !modelToolbarFallback) {
          const picked = pickAutoButtonFromRow(rowBtns, cr, { requireModelForFallback: true });
          if (picked) {
            const desc =
              picked.tier <= 3 && picked.btn
                ? buildComposerDockDescriptor(picked.btn, cur, rowBtns, capEl, porEl, patchedNode)
                : picked.tier === 4 && picked.leftAnchorBtn
                  ? buildComposerRightEndDockDescriptor(
                      picked.leftAnchorBtn,
                      cur,
                      rowBtns,
                      capEl,
                      porEl
                    )
                  : null;
            if (desc) {
              if (picked.tier <= 2) {
                return { composerCard: cur, bottomRowBtns: rowBtns, defaultRightDesc: desc, capEl, porEl };
              }
              modelToolbarFallback = {
                composerCard: cur,
                bottomRowBtns: rowBtns,
                defaultRightDesc: desc,
                capEl,
                porEl,
              };
              break;
            }
          }
        }
      }
      cur = cur.parentElement || cur.parentNode;
    }
  }
  return modelToolbarFallback || null;
}

function findHostComposerAutoTarget(capsuleNode = null, portalNode = null, patchedNode = null) {
  return findHostComposerContext(capsuleNode, portalNode, patchedNode)?.defaultRightDesc || null;
}

function liftNodeToDirectChild(node, container) {
  if (!node || !container) return null;
  let cur = node;
  while (cur && (cur.parentElement || cur.parentNode)) {
    const parent = cur.parentElement || cur.parentNode;
    if (parent === container) return cur;
    cur = parent;
  }
  return null;
}

function liftNodeToMultiChildParent(node, stopNode, capsuleNode, portalNode) {
  if (!node) return null;
  let cur = node;
  while (
    cur &&
    (cur.parentElement || cur.parentNode) &&
    (cur.parentElement || cur.parentNode) !== stopNode &&
    (cur.parentElement || cur.parentNode) !== document.body
  ) {
    const parent = cur.parentElement || cur.parentNode;
    if (getInFlowHostChildren(parent, capsuleNode, portalNode).length >= 2) {
      return { node: cur, parent };
    }
    cur = parent;
  }
  const parent = cur?.parentElement || cur?.parentNode || null;
  return parent ? { node: cur, parent } : null;
}

function findLowestCommonFlexAncestor(nodeA, nodeB, stopNode) {
  if (!nodeA || !nodeB) return null;
  const ancestors = new Set();
  let cur = nodeA.parentElement || nodeA.parentNode;
  while (cur && cur !== document.body) {
    ancestors.add(cur);
    if (cur === stopNode) break;
    cur = cur.parentElement || cur.parentNode;
  }
  cur = nodeB.parentElement || nodeB.parentNode;
  while (cur && cur !== document.body) {
    if (ancestors.has(cur) && isHorizontalFlexContainer(cur)) {
      const r = cur.getBoundingClientRect?.();
      if (!r || (r.height > 0 && r.height <= 72)) return cur;
    }
    if (cur === stopNode) break;
    cur = cur.parentElement || cur.parentNode;
  }
  return null;
}

function makeAfterHostSiblingTarget(
  refNode,
  targetContainer,
  composerCard,
  zoneId,
  composerGroup,
  leftClusterRightEdge,
  capsuleNode,
  portalNode
) {
  if (!refNode || !targetContainer) return null;
  const hostChildren = getInFlowHostChildren(targetContainer, capsuleNode, portalNode);
  const idx = hostChildren.indexOf(refNode);
  const nextHostChild = idx >= 0 && idx + 1 < hostChildren.length ? hostChildren[idx + 1] : null;
  return {
    kind: 'composer',
    zoneId,
    composerGroup,
    workbench: null,
    titlebar: composerCard,
    targetContainer,
    actionToolbar: null,
    anchorNode: nextHostChild,
    insertAfterNode: refNode,
    needsAutoMarginTransfer: false,
    leftClusterRightEdge,
  };
}

function makeBeforeHostSiblingTarget(
  anchorNode,
  targetContainer,
  composerCard,
  zoneId,
  composerGroup,
  leftClusterRightEdge
) {
  if (!anchorNode || !targetContainer) return null;
  return {
    kind: 'composer',
    zoneId,
    composerGroup,
    workbench: null,
    titlebar: composerCard,
    targetContainer,
    actionToolbar: null,
    anchorNode,
    insertAfterNode: null,
    needsAutoMarginTransfer: false,
    leftClusterRightEdge,
  };
}

/**
 * 解析 Antigravity 2.39.0 `.agy-composer-footer` 及通用输入底栏的 7 个可挂载插槽锚点。
 * 单次 DOM 扫描同时算出全部 7 个分区的精准插入点，缺失宿主按钮时平滑回退到相邻合法锚点。
 *
 * @param {{ capsuleNode?: Element | null, portalNode?: Element | null, patchedNode?: Element | null }} [options]
 * @returns {{ composerCard: Element, footerRow: Element | null, zones: Record<string, object>, defaultRightDesc: object } | null}
 */
export function resolveComposerZoneTargets(options = undefined) {
  const ctx = findHostComposerContext(
    options?.capsuleNode || null,
    options?.portalNode || null,
    options?.patchedNode || null
  );
  if (!ctx) return null;
  const { composerCard, bottomRowBtns, defaultRightDesc, capEl, porEl } = ctx;
  const leftClusterRightEdge = Number(defaultRightDesc?.leftClusterRightEdge || 0);

  let footerRow = null;
  if (typeof composerCard.querySelector === 'function') {
    const explicitFooter =
      composerCard.querySelector('.agy-composer-footer') ||
      composerCard.querySelector('[class*="@container/input-footer"]');
    if (
      explicitFooter &&
      !isNodeHiddenByStyle(explicitFooter) &&
      bottomRowBtns.some((b) => explicitFooter.contains?.(b.btn))
    ) {
      footerRow = explicitFooter;
    }
  }
  if (!footerRow && bottomRowBtns.length >= 2) {
    footerRow = findLowestCommonFlexAncestor(
      bottomRowBtns[0].btn,
      bottomRowBtns[bottomRowBtns.length - 1].btn,
      composerCard
    );
  }

  let leftGroup = null;
  let rightGroup = null;
  if (footerRow) {
    const rowChildren = getInFlowHostChildren(footerRow, capEl, porEl);
    if (
      rowChildren.length >= 2 &&
      isHorizontalFlexContainer(rowChildren[0]) &&
      isHorizontalFlexContainer(rowChildren[rowChildren.length - 1])
    ) {
      leftGroup = rowChildren[0];
      rightGroup = rowChildren[rowChildren.length - 1];
    }
  }

  const modelItem = bottomRowBtns.find(isComposerModelButtonItem) || null;
  const addItem =
    bottomRowBtns.find(isComposerAddButtonItem) ||
    (leftGroup && modelItem
      ? bottomRowBtns.find(
          (b) =>
            b !== modelItem &&
            leftGroup.contains?.(b.btn) &&
            b.rect.right <= modelItem.rect.left + 4
        ) || null
      : null);
  const modeItem = bottomRowBtns.find(isComposerModeButtonItem) || null;
  const ctxItem = bottomRowBtns.find(isComposerContextIndicatorItem) || null;
  const voiceItem = bottomRowBtns.find(isComposerVoiceButtonItem) || null;
  const explicitSendItem = [...bottomRowBtns].reverse().find(isComposerSendOrCancelItem) || null;
  const fallbackLastRight =
    rightGroup && bottomRowBtns.length > 0
      ? [...bottomRowBtns]
          .reverse()
          .find(
            (b) =>
              rightGroup.contains?.(b.btn) &&
              b !== modeItem &&
              b !== ctxItem &&
              b !== voiceItem
          ) || null
      : null;
  const sendItem = explicitSendItem || fallbackLastRight;

  const rightStartDesc = {
    ...defaultRightDesc,
    zoneId: 'composer_right_start',
    composerGroup: 'right',
  };

  // --- Left group zones (Image 2: [+] [✦ Model]) ---
  let leftStartDesc = null;
  if (leftGroup) {
    const leftHostChildren = getInFlowHostChildren(leftGroup, capEl, porEl);
    if (leftHostChildren.length > 0) {
      leftStartDesc = makeBeforeHostSiblingTarget(
        leftHostChildren[0],
        leftGroup,
        composerCard,
        'composer_left_start',
        'left',
        leftClusterRightEdge
      );
    }
  }
  if (!leftStartDesc) {
    const firstLeftBtn = addItem?.btn || modelItem?.btn || bottomRowBtns[0]?.btn || null;
    const lifted = liftNodeToMultiChildParent(firstLeftBtn, composerCard, capEl, porEl);
    if (lifted) {
      leftStartDesc = makeBeforeHostSiblingTarget(
        lifted.node,
        lifted.parent,
        composerCard,
        'composer_left_start',
        'left',
        leftClusterRightEdge
      );
    }
  }

  let leftMidDesc = null;
  if (modelItem) {
    const modelChildInLeft = leftGroup ? liftNodeToDirectChild(modelItem.btn, leftGroup) : null;
    if (modelChildInLeft) {
      leftMidDesc = makeBeforeHostSiblingTarget(
        modelChildInLeft,
        leftGroup,
        composerCard,
        'composer_left_mid',
        'left',
        leftClusterRightEdge
      );
    } else {
      const lifted = liftNodeToMultiChildParent(modelItem.btn, composerCard, capEl, porEl);
      if (lifted) {
        leftMidDesc = makeBeforeHostSiblingTarget(
          lifted.node,
          lifted.parent,
          composerCard,
          'composer_left_mid',
          'left',
          leftClusterRightEdge
        );
      }
    }
  } else if (addItem) {
    const addChildInLeft = leftGroup ? liftNodeToDirectChild(addItem.btn, leftGroup) : null;
    if (addChildInLeft) {
      leftMidDesc = makeAfterHostSiblingTarget(
        addChildInLeft,
        leftGroup,
        composerCard,
        'composer_left_mid',
        'left',
        leftClusterRightEdge,
        capEl,
        porEl
      );
    }
  }

  let leftEndDesc = null;
  if (leftGroup) {
    const refInLeft =
      (modelItem && liftNodeToDirectChild(modelItem.btn, leftGroup)) ||
      (addItem && liftNodeToDirectChild(addItem.btn, leftGroup)) ||
      getInFlowHostChildren(leftGroup, capEl, porEl).slice(-1)[0] ||
      null;
    if (refInLeft) {
      leftEndDesc = makeAfterHostSiblingTarget(
        refInLeft,
        leftGroup,
        composerCard,
        'composer_left_end',
        'left',
        leftClusterRightEdge,
        capEl,
        porEl
      );
    } else {
      leftEndDesc = {
        kind: 'composer',
        zoneId: 'composer_left_end',
        composerGroup: 'left',
        workbench: null,
        titlebar: composerCard,
        targetContainer: leftGroup,
        actionToolbar: null,
        anchorNode: null,
        insertAfterNode: null,
        needsAutoMarginTransfer: false,
        leftClusterRightEdge,
      };
    }
  } else if (modelItem || addItem) {
    const refBtn = modelItem?.btn || addItem?.btn;
    const lifted = liftNodeToMultiChildParent(refBtn, composerCard, capEl, porEl);
    if (lifted) {
      leftEndDesc = makeAfterHostSiblingTarget(
        lifted.node,
        lifted.parent,
        composerCard,
        'composer_left_end',
        'left',
        leftClusterRightEdge,
        capEl,
        porEl
      );
    }
  }

  // --- Right group zones (Image 1: [🛡️ 极速] [○] [🎙️] [→]) ---
  let rightAfterModeDesc = null;
  if (ctxItem) {
    const ctxInRight = rightGroup ? liftNodeToDirectChild(ctxItem.btn, rightGroup) : null;
    if (ctxInRight) {
      rightAfterModeDesc = makeBeforeHostSiblingTarget(
        ctxInRight,
        rightGroup,
        composerCard,
        'composer_right_after_mode',
        'right',
        leftClusterRightEdge
      );
    } else {
      const lifted = liftNodeToMultiChildParent(ctxItem.btn, composerCard, capEl, porEl);
      if (lifted) {
        rightAfterModeDesc = makeBeforeHostSiblingTarget(
          lifted.node,
          lifted.parent,
          composerCard,
          'composer_right_after_mode',
          'right',
          leftClusterRightEdge
        );
      }
    }
  } else if (modeItem) {
    const modeInRight = rightGroup ? liftNodeToDirectChild(modeItem.btn, rightGroup) : null;
    const lifted = modeInRight
      ? { node: modeInRight, parent: rightGroup }
      : liftNodeToMultiChildParent(modeItem.btn, composerCard, capEl, porEl);
    if (lifted) {
      rightAfterModeDesc = makeAfterHostSiblingTarget(
        lifted.node,
        lifted.parent,
        composerCard,
        'composer_right_after_mode',
        'right',
        leftClusterRightEdge,
        capEl,
        porEl
      );
    }
  }

  let rightAfterContextDesc = null;
  if (ctxItem) {
    const ctxInRight = rightGroup ? liftNodeToDirectChild(ctxItem.btn, rightGroup) : null;
    const lifted = ctxInRight
      ? { node: ctxInRight, parent: rightGroup }
      : liftNodeToMultiChildParent(ctxItem.btn, composerCard, capEl, porEl);
    if (lifted) {
      rightAfterContextDesc = makeAfterHostSiblingTarget(
        lifted.node,
        lifted.parent,
        composerCard,
        'composer_right_after_context',
        'right',
        leftClusterRightEdge,
        capEl,
        porEl
      );
    }
  } else if (voiceItem) {
    const voiceInRight = rightGroup ? liftNodeToDirectChild(voiceItem.btn, rightGroup) : null;
    const lifted = voiceInRight
      ? { node: voiceInRight, parent: rightGroup }
      : liftNodeToMultiChildParent(voiceItem.btn, composerCard, capEl, porEl);
    if (lifted) {
      rightAfterContextDesc = makeBeforeHostSiblingTarget(
        lifted.node,
        lifted.parent,
        composerCard,
        'composer_right_after_context',
        'right',
        leftClusterRightEdge
      );
    }
  }

  let rightBeforeSendDesc = null;
  if (sendItem) {
    const lifted = liftNodeToMultiChildParent(
      sendItem.btn,
      footerRow || composerCard,
      capEl,
      porEl
    );
    if (lifted) {
      rightBeforeSendDesc = makeBeforeHostSiblingTarget(
        lifted.node,
        lifted.parent,
        composerCard,
        'composer_right_before_send',
        'right',
        leftClusterRightEdge
      );
    }
  }

  const enrichZoneTarget = (desc, zoneId, fallbackGroup) => {
    if (!desc) return null;
    return {
      ...desc,
      zoneId,
      composerGroup: desc.composerGroup || fallbackGroup,
      footerRow,
      leftGroup,
      rightGroup,
    };
  };

  const zones = {
    composer_left_start: enrichZoneTarget(
      leftStartDesc || leftMidDesc || leftEndDesc || rightStartDesc,
      'composer_left_start',
      'left'
    ),
    composer_left_mid: enrichZoneTarget(
      leftMidDesc || leftEndDesc || leftStartDesc || rightStartDesc,
      'composer_left_mid',
      'left'
    ),
    composer_left_end: enrichZoneTarget(
      leftEndDesc || leftMidDesc || leftStartDesc || rightStartDesc,
      'composer_left_end',
      'left'
    ),
    composer_right_start: enrichZoneTarget(rightStartDesc, 'composer_right_start', 'right'),
    composer_right_after_mode: enrichZoneTarget(
      rightAfterModeDesc || rightStartDesc,
      'composer_right_after_mode',
      'right'
    ),
    composer_right_after_context: enrichZoneTarget(
      rightAfterContextDesc || rightAfterModeDesc || rightStartDesc,
      'composer_right_after_context',
      'right'
    ),
    composer_right_before_send: enrichZoneTarget(
      rightBeforeSendDesc || rightAfterContextDesc || rightAfterModeDesc || rightStartDesc,
      'composer_right_before_send',
      'right'
    ),
  };

  return {
    composerCard,
    footerRow,
    leftGroup,
    rightGroup,
    zones,
    defaultRightDesc: zones.composer_right_start,
  };
}

export function resolveTopbarDockTarget() {
  const ideTarget = findIdeWorkbenchTitlebar();
  if (ideTarget) return ideTarget;
  const titlebar = findHostTitlebar();
  if (!titlebar) return null;
  let targetContainer = titlebar;
  const hostChildren = getInFlowHostChildren(titlebar);
  const explicitRight = titlebar.querySelector(':scope > div.shrink-0');
  const rightGroup =
    (explicitRight && !isOverlayHostNode(explicitRight) ? explicitRight : null) ||
    (hostChildren.length > 0 ? hostChildren[hostChildren.length - 1] : null);
  const firstHostChild = hostChildren[0] || null;
  if (rightGroup && rightGroup !== firstHostChild) {
    targetContainer = rightGroup;
  }
  return {
    kind: 'flow',
    zoneId: 'topbar',
    workbench: null,
    titlebar,
    targetContainer,
    actionToolbar: null,
  };
}

export function isImmediatelyBeforeNode(node, refNode) {
  if (!node || !refNode) return false;
  if (node.nextElementSibling !== undefined) {
    return node.nextElementSibling === refNode;
  }
  if (node.nextSibling !== undefined) {
    return node.nextSibling === refNode;
  }
  const parent = node.parentElement || node.parentNode;
  if (!parent?.children) return false;
  const idx = Array.prototype.indexOf.call(parent.children, node);
  return idx >= 0 && parent.children[idx + 1] === refNode;
}

export function isIdeExtensionChatFrame() {
  if (typeof window === 'undefined') return false;
  if (readInjectedWindowBridge()?.isIdeChatFrame === true) return true;
  return /[?&]extension(?:View|Variant)=/i.test(String(window.location?.search || ''));
}

export function resolveActiveDockTarget(options = undefined) {
  const settings = telemetryStore.getState().telemetry?.settings;
  const mountMode =
    options?.mountMode || resolveClientEffectiveOverlayMountMode(settings);
  if (isIdeExtensionChatFrame()) {
    if (mountMode !== 'composer') return null;
    return findHostComposerAutoTarget(
      options?.capsuleNode || null,
      options?.portalNode || null,
      options?.patchedNode || null
    );
  }
  if (mountMode === 'composer') {
    const composerTarget = findHostComposerAutoTarget(
      options?.capsuleNode || null,
      options?.portalNode || null,
      options?.patchedNode || null
    );
    if (composerTarget) return composerTarget;
  }
  return resolveTopbarDockTarget();
}

export function findNativeTopRightAnchor() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return null;
  }
  const auxToggle = document.querySelector('[data-testid="toggle-aux-sidebar"]');
  if (auxToggle?.closest) {
    return auxToggle.closest('div.absolute.right-0.top-0') || auxToggle;
  }
  const candidates = document.querySelectorAll('button, a, [role="button"]');
  for (const btn of candidates) {
    const text = String(btn.textContent || '').trim();
    if (
      (text === 'Open IDE' || text === '打开 IDE' || text.includes('Open IDE') || text.includes('打开 IDE')) &&
      btn.getBoundingClientRect?.().top < 52
    ) {
      return btn.closest?.('div.flex.items-center, div.absolute.right-0') || btn;
    }
  }
  return document.querySelector('div.absolute.right-0.top-0');
}

export function getLeftSidebarRightEdge(vw) {
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    if (document.querySelector('.monaco-workbench')) {
      return 0;
    }
    const navEl = document.querySelector('div[role="navigation"]');
    if (navEl?.getBoundingClientRect) {
      const nr = navEl.getBoundingClientRect();
      if (nr.width > 0 && nr.left <= 8 && nr.right > 0 && nr.right < vw - 280) {
        return Math.ceil(nr.right);
      }
    }
  }
  return 0;
}

const NATIVE_BROWSER_PANE_SELECTORS = [
  '[data-testid="builtin-browser-pane"]',
  '[data-testid="wcv-browser-proxy"]',
];
const RIGHT_SIDEBAR_SASH_SELECTORS = [
  '[data-testid="side-panel-sash"]',
  '[data-testid="aux-pane-sash"]',
];
const RIGHT_SIDEBAR_PANE_SELECTORS = [
  ...NATIVE_BROWSER_PANE_SELECTORS,
  '.monaco-workbench .part.auxiliarybar',
  '.monaco-workbench .part.sidebar.right',
  '[data-testid="aux-pane"]',
  '[data-testid="aux-sidebar"]',
  'aside[data-side="right"]',
  'iframe[src*="usage-monitor"]',
  'webview[src*="usage-monitor"]',
];

function isNodeOrAncestorHidden(el) {
  for (let node = el; node; node = node.parentElement) {
    if (isNodeHiddenByStyle(node)) return true;
  }
  return false;
}

const RIGHT_SIDEBAR_LAYOUT_COMBINED_SELECTOR = [
  ...RIGHT_SIDEBAR_SASH_SELECTORS,
  ...RIGHT_SIDEBAR_PANE_SELECTORS,
].join(', ');

// Include hidden panes so their subsequent opening also triggers layout observation.
export function getRightSidebarLayoutElements() {
  if (typeof document === 'undefined') return [];
  if (typeof document.querySelectorAll === 'function') {
    try {
      return Array.from(document.querySelectorAll(RIGHT_SIDEBAR_LAYOUT_COMBINED_SELECTOR));
    } catch {
      // Fall back to individual queries on non-standard mock DOM implementations
    }
  }
  return querySimpleSelectorList(document, [
    ...RIGHT_SIDEBAR_SASH_SELECTORS,
    ...RIGHT_SIDEBAR_PANE_SELECTORS,
  ]);
}

/**
 * 检测主窗口内置浏览器、右侧辅助栏或 IDE `.part.auxiliarybar` 的左边界 X 坐标，
 * 供顶栏浮动面板做右边界避让，避免被原生浏览器视图覆盖或跨过分栏线遮挡右侧栏内容。
 * `nativeBrowserOnly` 仅检测会覆盖 DOM z-index 的原生浏览器容器，适用于 IDE 全宽标题栏下
 * 避免普通 DOM `.part.auxiliarybar` 将右上角胶囊浮层挤偏。
 * 未展开或边界不合理时返回 `0`。
 *
 * @param {number} vw
 * @param {{ nativeBrowserOnly?: boolean }} [options]
 * @returns {number}
 */
export function getRightSidebarLeftEdge(vw, options = undefined) {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return 0;
  }
  const safeVw = Number(vw || 0);
  if (!(safeVw > 320)) return 0;

  const nativeBrowserOnly = Boolean(options?.nativeBrowserOnly);
  const candidates = nativeBrowserOnly
    ? querySimpleSelectorList(document, NATIVE_BROWSER_PANE_SELECTORS)
    : getRightSidebarLayoutElements();

  let minLeftEdge = 0;
  for (const el of candidates) {
    if (!el || isOverlayHostNode(el)) continue;
    if (isNodeOrAncestorHidden(el) || !el.getBoundingClientRect) continue;
    const r = el.getBoundingClientRect();
    const isSash =
      !nativeBrowserOnly &&
      /^(?:side-panel|aux-pane)-sash$/.test(el.getAttribute?.('data-testid') || '');
    const hasUsableBox = isSash ? r.width > 0 || r.height > 0 : r.width >= 120 && r.height > 0;
    if (
      hasUsableBox &&
      r.left > 24 &&
      r.left < safeVw - 40 &&
      (isSash || r.right >= safeVw - 24)
    ) {
      const edge = Math.floor(r.left);
      if (minLeftEdge === 0 || edge < minLeftEdge) {
        minLeftEdge = edge;
      }
    }
  }
  if (minLeftEdge > 0 || nativeBrowserOnly) return minLeftEdge;

  const tbEl = findHostTitlebar();
  if (tbEl && !isNodeOrAncestorHidden(tbEl) && tbEl.getBoundingClientRect) {
    const tr = tbEl.getBoundingClientRect();
    if (tr.width >= 300 && tr.height > 0 && tr.right > 300 && tr.right < safeVw - 160) {
      return Math.floor(tr.right);
    }
  }
  return 0;
}

/**
 * 定位当前宿主聊天主区域的视口边界 (`paneRect`) 与底部输入框卡片边界 (`composerRect`)，
 * 供主会话 Prompt Cache 临期边缘光影与输入框上方悬浮提醒条精准贴合，绝不篡改宿主 DOM。
 *
 * @param {Element | null} [capsuleNode=null]
 * @param {Element | null} [portalNode=null]
 * @returns {{ paneRect: { left: number, top: number, right: number, bottom: number, width: number, height: number }, composerRect: { left: number, top: number, right: number, bottom: number, width: number, height: number } | null }}
 */
export function resolveHostChatAlertGeometry(capsuleNode = null, portalNode = null) {
  const vw = Number(typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280);
  const vh = Number(typeof window !== 'undefined' ? window.innerHeight || 800 : 800);

  let paneLeft = 0;
  let paneRight = vw;
  let paneTop = 0;
  const paneBottom = vh;

  if (!isIdeExtensionChatFrame()) {
    const leftEdge = getLeftSidebarRightEdge(vw);
    const rightEdge = getRightSidebarLeftEdge(vw);
    if (leftEdge > 0 && leftEdge < vw - 220) {
      paneLeft = leftEdge;
    }
    if (rightEdge > paneLeft + 220) {
      paneRight = Math.min(vw, rightEdge);
    }
    const tbEl = findHostTitlebar();
    if (tbEl && !isNodeOrAncestorHidden(tbEl) && tbEl.getBoundingClientRect) {
      const tr = tbEl.getBoundingClientRect();
      if (tr.bottom > 0 && tr.bottom <= 72 && tr.width >= 200) {
        paneTop = Math.round(tr.bottom);
      }
    }
  }

  const paneRect = {
    left: Math.max(0, Math.round(paneLeft)),
    top: Math.max(0, Math.round(paneTop)),
    right: Math.min(vw, Math.round(paneRight)),
    bottom: Math.round(paneBottom),
    width: Math.max(200, Math.round(paneRight - paneLeft)),
    height: Math.max(160, Math.round(paneBottom - paneTop)),
  };

  let composerRect = null;
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    const capEl = capsuleNode || document.getElementById?.(CAPSULE_HOST_ID) || null;
    const porEl = portalNode || document.getElementById?.(PORTAL_HOST_ID) || null;
    const desc = findHostComposerAutoTarget(capEl, porEl);
    const cardRect = desc?.titlebar?.getBoundingClientRect?.();
    if (
      cardRect &&
      cardRect.width >= 180 &&
      cardRect.height >= 36 &&
      cardRect.height <= Math.min(440, paneRect.height * 0.72) &&
      cardRect.top >= paneRect.top + 32 &&
      cardRect.bottom <= vh + 8
    ) {
      composerRect = {
        left: Math.round(cardRect.left),
        top: Math.round(cardRect.top),
        right: Math.round(cardRect.right),
        bottom: Math.round(cardRect.bottom),
        width: Math.round(cardRect.width),
        height: Math.round(cardRect.height),
      };
    } else {
      const rawEditors = querySimpleSelectorList(document, [
        'textarea',
        '[contenteditable="true"]',
        '[role="textbox"]',
        '[data-lexical-editor]',
        '.ProseMirror',
      ]);
      let best = null;
      let bestScore = -Infinity;
      for (const ed of rawEditors) {
        if (!ed || isInsideOverlayHost(ed, capEl, porEl)) continue;
        if (isNodeHiddenByStyle(ed) || hasExcludedComposerAncestor(ed)) continue;
        const er = resolveComposerEditorRect(ed);
        if (!er || er.width < 160 || er.height < 16 || er.height > 360) continue;
        if (er.top < paneRect.top + 40 || er.bottom > vh + 8) continue;
        const score = er.bottom + er.width * 0.25;
        if (score > bestScore) {
          bestScore = score;
          let boxRect = er;
          let p = ed.parentElement || ed.parentNode;
          for (let d = 0; d < 4 && p && p !== document.body; d += 1) {
            const pr = p.getBoundingClientRect?.();
            if (
              pr &&
              pr.width >= er.width &&
              pr.width <= paneRect.width - 8 &&
              pr.height >= er.height &&
              pr.height <= Math.min(340, paneRect.height * 0.65)
            ) {
              boxRect = pr;
            }
            p = p.parentElement || p.parentNode;
          }
          best = boxRect;
        }
      }
      if (best) {
        composerRect = {
          left: Math.round(best.left),
          top: Math.round(best.top),
          right: Math.round(best.right),
          bottom: Math.round(best.bottom),
          width: Math.round(best.width),
          height: Math.round(best.height),
        };
      }
    }
  }

  return { paneRect, composerRect };
}

/**
 * 在主窗口挂载双栖顶栏胶囊和完整四标签悬浮面板，并注册 `window.__AGUsageMonitorOverlay` 生命周期句柄。
 */
const CAPSULE_EXCLUDED_CSS_SECTIONS = new Set([
  'src/styles/views-overview.css',
  'src/styles/views-consumption.css',
  'src/styles/views-tables.css',
  'src/styles/views-settings.css',
  'src/styles/controls.css',
  'src/styles/ui/panel.css',
  'src/styles/ui/button.css',
  'src/styles/ui/fields.css',
  'src/styles/ui/navigation.css',
  'src/styles/ui/feedback.css',
  'src/styles/popovers.css',
]);

let sharedOverlayStyleSheetMemo = { rawCss: '', sheet: null };

function buildSlimCapsuleCss(fullCss) {
  if (!fullCss || !fullCss.includes('/* --- src/styles/')) return fullCss;
  return fullCss
    .split(/(?=\/\* --- src\/styles\/)/)
    .filter((block) => {
      const m = block.match(/^\/\* --- (src\/styles\/[^\s]+) --- \*\//);
      return !m || !CAPSULE_EXCLUDED_CSS_SECTIONS.has(m[1]);
    })
    .join('');
}

export function readHostComposerSelectedModel(
  capsuleNode,
  portalNode,
  cachedBtn = null,
  { allowFallbackScan = true } = {}
) {
  if (typeof document === 'undefined') return { text: '', btn: null };
  if (
    cachedBtn &&
    cachedBtn.isConnected &&
    !isInsideOverlayHost(cachedBtn, capsuleNode, portalNode) &&
    !isNodeHiddenByStyle(cachedBtn)
  ) {
    const fastText = cleanComposerButtonText(cachedBtn);
    if (
      fastText &&
      (cachedBtn.getAttribute?.('data-testid') === 'model-selector-trigger' ||
        COMPOSER_MODEL_LABEL_RE.test(fastText))
    ) {
      return { text: fastText, btn: cachedBtn };
    }
  }
  if (typeof document.querySelectorAll === 'function') {
    try {
      const triggers = document.querySelectorAll('[data-testid="model-selector-trigger"]');
      for (const btn of triggers) {
        if (!btn || isInsideOverlayHost(btn, capsuleNode, portalNode) || isNodeHiddenByStyle(btn)) {
          continue;
        }
        const text = cleanComposerButtonText(btn);
        if (text) return { text, btn };
      }
    } catch {
      // ignore selector error in minimal mock DOM
    }
  }
  if (!allowFallbackScan) return { text: '', btn: null };
  const ctx = findHostComposerContext(capsuleNode, portalNode, null);
  const modelItem = ctx?.bottomRowBtns?.find?.(isComposerModelButtonItem) || null;
  if (modelItem?.btn) {
    const text = modelItem.cleanText || cleanComposerButtonText(modelItem.btn);
    if (text) return { text, btn: modelItem.btn };
  }
  return { text: '', btn: null };
}

export function attachShadowStyles(shadowRoot, fullCss, { slimCapsule = false } = {}) {
  if (!shadowRoot) return;
  if (
    fullCss &&
    typeof CSSStyleSheet === 'function' &&
    typeof CSSStyleSheet.prototype?.replaceSync === 'function' &&
    Array.isArray(shadowRoot.adoptedStyleSheets)
  ) {
    try {
      if (sharedOverlayStyleSheetMemo.rawCss !== fullCss || !sharedOverlayStyleSheetMemo.sheet) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(fullCss);
        sharedOverlayStyleSheetMemo = { rawCss: fullCss, sheet };
      }
      shadowRoot.adoptedStyleSheets = [sharedOverlayStyleSheetMemo.sheet];
      return;
    } catch (error) {
      const isDomCompatError =
        (typeof DOMException !== 'undefined' && error instanceof DOMException) ||
        error?.name === 'NotAllowedError' ||
        error?.name === 'SecurityError';
      if (!isDomCompatError) throw error;
    }
  }
  const styleEl = document.createElement('style');
  styleEl.textContent = slimCapsule ? buildSlimCapsuleCss(fullCss) : fullCss;
  shadowRoot.appendChild(styleEl);
}
