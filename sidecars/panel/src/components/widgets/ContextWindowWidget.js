/**
 * @fileoverview Standalone decoupled Context Window Widget (`ContextWindowWidget.js`).
 * Supports both interactive multi-agent inspector mode (`LiveOverviewView`)
 * and pointer-events-none in-place pre-allocated mode (`WindowOverlayShell` hover popup).
 */

import { defineComponent } from '../../core/component.js';
import {
  applyContextChannelColorVar,
  applyStageColorVars,
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchText,
} from '../../core/domPatch.js';
import {
  formatPctNumber,
  formatTokens,
  getEffectiveTokenUnitSig,
  resolveMetricStageStyle,
} from '../../core/formatters.js';
import { CustomScrollbar } from '../ui/CustomScrollbar.js';
import { createHoverPopover } from '../ui/HoverPopover.js';
import { resolveModelDisplayInfo } from '../../domain/modelPresentation.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { formatAgentBadgeText, formatAgentLabel, getAgentBadgeClass } from '../../domain/agentPresentation.js';
import { resolveScopedConversation } from '../../domain/telemetrySelectors.js';
import {
  resolveCapsuleSlotConfig,
  resolveEffectiveModuleConfigs,
} from '../../../shared/settings-normalization.mjs';
import {
  evaluatePromptCacheStatus,
  formatPromptCacheCountdown,
} from '../../../shared/telemetry-display-rules.mjs';
import { ContextSegmentMeter } from './ContextSegmentMeter.js';

const CTX_PILL_BASE_PAD_PX = 14;
const CTX_CJK_CHAR_PX = 11;
const CTX_ASCII_CHAR_PX = 6.1;
const CTX_PILL_GAP_PX = 4;
const CTX_DEFAULT_BAR_WIDTH_PX = 310;

function estimateCtxPillWidth(text, withChevron = false) {
  let w = CTX_PILL_BASE_PAD_PX + (withChevron ? 14 : 0);
  for (const ch of String(text || '')) {
    w += ch.charCodeAt(0) > 255 ? CTX_CJK_CHAR_PX : CTX_ASCII_CHAR_PX;
  }
  return Math.ceil(w);
}

/**
 * 10 通道上下文窗口构成定义（通过动态 getter 自动跟随当前激活语言）。
 */
export const CTX_CHANNEL_DEFS = [
  {
    key: 'assistant',
    labelKey: 'ctx.ch.assistant',
    titleKey: 'ctx.ch.assistantTitle',
    get label() {
      return t(this.labelKey);
    },
    get title() {
      return t(this.titleKey);
    },
    segClass: 'seg-assistant',
    getValue: (c) => Number(c.assistantTokens || 0),
  },
  {
    key: 'toolResults',
    labelKey: 'ctx.ch.toolResults',
    titleKey: 'ctx.ch.toolResultsTitle',
    get label() {
      return t(this.labelKey);
    },
    get title() {
      return t(this.titleKey);
    },
    segClass: 'seg-tool-results',
    getValue: (c) => Number(c.toolResultsTokens || 0),
  },
  {
    key: 'userInput',
    labelKey: 'ctx.ch.userInput',
    titleKey: 'ctx.ch.userInputTitle',
    get label() {
      return t(this.labelKey);
    },
    get title() {
      return t(this.titleKey);
    },
    segClass: 'seg-user-input',
    getValue: (c) => Number(c.userInputTokens ?? c.messagesTokens ?? 0),
  },
  {
    key: 'subagent',
    labelKey: 'ctx.ch.subagent',
    titleKey: 'ctx.ch.subagentTitle',
    get label() {
      return t(this.labelKey);
    },
    get title() {
      return t(this.titleKey);
    },
    segClass: 'seg-subagent-msg',
    getValue: (c) => Number(c.subagentTokens || 0),
  },
  {
    key: 'checkpoint',
    labelKey: 'ctx.ch.checkpoint',
    titleKey: 'ctx.ch.checkpointTitle',
    get label() {
      return t(this.labelKey);
    },
    get title() {
      return t(this.titleKey);
    },
    segClass: 'seg-checkpoint',
    getValue: (c) => Number(c.checkpointTokens || 0),
  },
  {
    key: 'systemPrompt',
    labelKey: 'ctx.ch.systemPrompt',
    titleKey: 'ctx.ch.systemPromptTitle',
    get label() {
      return t(this.labelKey);
    },
    get title() {
      return t(this.titleKey);
    },
    segClass: 'seg-system-prompt',
    getValue: (c) => Number(c.systemPromptTokens || 0),
  },
  {
    key: 'systemTools',
    labelKey: 'ctx.ch.systemTools',
    titleKey: 'ctx.ch.systemToolsTitle',
    get label() {
      return t(this.labelKey);
    },
    get title() {
      return t(this.titleKey);
    },
    segClass: 'seg-system-tools',
    getValue: (c) => Number(c.systemToolsTokens || 0),
  },
  {
    key: 'mcpTools',
    labelKey: 'ctx.ch.mcpTools',
    titleKey: 'ctx.ch.mcpToolsTitle',
    get label() {
      return t(this.labelKey);
    },
    get title() {
      return t(this.titleKey);
    },
    segClass: 'seg-mcp-tools',
    getValue: (c) => Number(c.mcpToolsTokens || 0),
  },
  {
    key: 'skills',
    labelKey: 'ctx.ch.skills',
    titleKey: 'ctx.ch.skillsTitle',
    get label() {
      return t(this.labelKey);
    },
    get title() {
      return t(this.titleKey);
    },
    segClass: 'seg-skills',
    getValue: (c) => Number(c.skillsTokens || 0),
  },
  {
    key: 'userRules',
    labelKey: 'ctx.ch.userRules',
    titleKey: 'ctx.ch.userRulesTitle',
    get label() {
      return t(this.labelKey);
    },
    get title() {
      return t(this.titleKey);
    },
    segClass: 'seg-user-rules',
    getValue: (c) => Number(c.userRulesTokens || 0),
  },
];

/**
 * 格式化上下文窗口图例项的占比百分比文本。
 * 数值或总量为 0 / 非正数 / 非法值时返回空串（由调用方隐藏）；
 * 占比大于 0 且小于 0.1% 时返回 `<0.1%`；其余复用 `formatPctNumber`。
 *
 * @param {number} val
 * @param {number} total
 * @returns {string}
 */
export function formatContextLegendPct(val, total) {
  const v = Number(val);
  const tot = Number(total);
  if (!Number.isFinite(v) || !Number.isFinite(tot) || v <= 0 || tot <= 0) {
    return '';
  }
  const pct = Math.min(100, (v / tot) * 100);
  if (pct < 0.1) {
    return '<0.1%';
  }
  return formatPctNumber(pct, { withSymbol: true });
}

function formatCtxDetailScopeTag(item) {
  if (!item) return '';
  if (Number(item.toolCount) > 0) {
    return t('ctx.detail.toolCount', { count: Number(item.toolCount) });
  }
  const scope = String(item.scope || '').trim();
  if (scope === 'builtin') return t('ctx.detail.scopeBuiltin');
  if (scope === 'global') return t('ctx.detail.scopeGlobal');
  if (scope === 'workspace') return t('ctx.detail.scopeWorkspace');
  if (scope === 'plugin') {
    return item.pluginName
      ? `${t('ctx.detail.scopePlugin')}:${item.pluginName}`
      : t('ctx.detail.scopePlugin');
  }
  return '';
}

function buildCtxDetailSig(chKey, val, pct, details, locale) {
  const list = Array.isArray(details) ? details : [];
  const head = list[0] ? `${list[0].name}:${list[0].tokens}` : '';
  const tail = list.length > 1 ? `${list[list.length - 1].name}:${list[list.length - 1].tokens}` : '';
  return `${locale}|${getEffectiveTokenUnitSig(locale)}|${chKey}|${val}|${pct.toFixed(2)}|${list.length}|${head}|${tail}`;
}

function buildCtxSegmentHoverContent({ ch, val, pct, details }) {
  const pctStr = formatPctNumber(pct, { withSymbol: true });
  const nodes = [
    h('div', { className: 'ctx-tip-head' }, [
      h('span', { className: 'ctx-tip-title-wrap' }, [
        h('span', { className: `swatch ${ch.segClass}`, 'aria-hidden': 'true' }),
        h('span', { className: 'ctx-tip-title', text: ch.label }),
      ]),
      h('span', {
        className: 'ctx-tip-metric text-mono',
        text: `${formatTokens(val)} · ${pctStr}`,
      }),
    ]),
  ];
  if (Array.isArray(details) && details.length > 0) {
    const previewNames = details
      .slice(0, 3)
      .map((item) => item.name)
      .join(' · ');
    const moreSuffix = details.length > 3 ? ` …` : '';
    nodes.push(
      h('div', {
        className: 'ctx-tip-summary',
        text: `${t('ctx.detail.itemCount', { count: details.length })} · ${previewNames}${moreSuffix}`,
      })
    );
  }
  return nodes;
}

function buildCtxLegendHoverContent({ ch, val, pct, details }) {
  const pctStr = formatPctNumber(pct, { withSymbol: true });
  const hasDetails = Array.isArray(details) && details.length > 0;
  const titleNodes = [
    h('span', { className: `swatch ${ch.segClass}`, 'aria-hidden': 'true' }),
    h('span', { className: 'ctx-tip-title', text: ch.label }),
  ];
  if (hasDetails) {
    titleNodes.push(
      h('span', {
        className: 'ctx-tip-count text-mono',
        text: String(details.length),
      })
    );
  }
  const nodes = [
    h('div', { className: 'ctx-tip-head' }, [
      h('span', { className: 'ctx-tip-title-wrap' }, titleNodes),
      h('span', {
        className: 'ctx-tip-metric text-mono',
        text: `${formatTokens(val)} · ${pctStr}`,
      }),
    ]),
  ];
  if (!hasDetails) {
    return nodes;
  }

  const listRows = details.map((item) => {
    const tagText = formatCtxDetailScopeTag(item);
    const leftNodes = [
      h('span', { className: 'ctx-detail-name text-mono', text: item.name }),
    ];
    if (tagText) {
      leftNodes.push(h('span', { className: 'ctx-detail-tag', text: tagText }));
    }
    const tokNum = Math.max(0, Math.round(Number(item.tokens || 0)));
    const tokStr =
      tokNum > 0 ? `${item.exact ? '' : '~'}${formatTokens(tokNum)}` : '—';
    const rowChildren = [
      h('div', { className: 'ctx-detail-row-main' }, [
        h('span', { className: 'ctx-detail-left' }, leftNodes),
        h('span', { className: 'ctx-detail-tok text-mono', text: tokStr }),
      ]),
    ];
    if (Array.isArray(item.subItems) && item.subItems.length > 0) {
      const moreCount = Math.max(0, Number(item.toolCount || item.subItems.length) - item.subItems.length);
      const subText =
        moreCount > 0
          ? `${item.subItems.join(', ')} +${moreCount}`
          : item.subItems.join(', ');
      rowChildren.push(h('div', { className: 'ctx-detail-sub text-mono', text: subText }));
    }
    return h('div', { className: 'ctx-detail-row' }, rowChildren);
  });

  const listEl = h('div', { className: 'ctx-detail-list' }, listRows);
  const listScrollbar = CustomScrollbar({
    contentEl: listEl,
    className: 'ctx-detail-scroll-host is-compact-scroll',
  });
  nodes.push(listScrollbar.el);
  return { nodes, scrollbar: listScrollbar };
}

export const ContextWindowWidget = defineComponent({
  name: 'ContextWindowWidget',
  setup({ props, onCleanup }) {
    const widgetMode = props.mode === 'hover' ? 'hover' : 'overview';
    const singleSlot = Boolean(props.singleSlot);
    const preview = Boolean(props.preview);
    const previewEditable = Boolean(props.previewEditable);
    const hoverInteractive = Boolean(props.hoverInteractive);
    const interactiveInspector = props.interactiveInspector !== false;
    const enableRichHover = interactiveInspector || preview || hoverInteractive;
    const onClickSubElement =
      typeof props.onClickSubElement === 'function' ? props.onClickSubElement : null;
    const onRestoreSubElement =
      typeof props.onRestoreSubElement === 'function' ? props.onRestoreSubElement : null;
    const onLayoutChange =
      typeof props.onLayoutChange === 'function' ? props.onLayoutChange : null;
    let localCtxAgentId = 'main';
    const getCtxAgentId =
      typeof props.getCtxAgentId === 'function'
        ? props.getCtxAgentId
        : () => localCtxAgentId;
    const setCtxAgentId =
      typeof props.setCtxAgentId === 'function'
        ? props.setCtxAgentId
        : (nextId) => {
            localCtxAgentId = nextId;
            if (latestData) update({ data: latestData });
          };

    function bindSubEditable(el, subKey, extraFn = null) {
      if (!previewEditable || !onClickSubElement || !el) return;
      patchClasses(el, { 'is-canvas-sub-editable': true });
      patchAttr(el, 'data-sub-part', subKey);
      el.addEventListener?.('pointerdown', (e) => {
        e?.stopPropagation?.();
      });
      el.addEventListener?.('click', (e) => {
        e?.stopPropagation?.();
        const extra = typeof extraFn === 'function' ? extraFn() : extraFn || {};
        onClickSubElement(subKey, el, extra);
      });
    }

    const titleIconEl = createSvgIcon('layers', { size: 13 });
    const titleTextEl = h('span', { text: t('module.context') });
    bindSubEditable(titleTextEl, 'title');

    const ctxAgentBadge = h('span', {
      className: 'agent-badge badge-main',
      hidden: true,
      text: t('fmt.mainAgent'),
    });
    bindSubEditable(ctxAgentBadge, 'agentBadge');

    const ctxCachePillTextEl = h('span', { className: 'ctx-cache-ttl-text', text: '' });
    const ctxCachePillEl = h(
      'span',
      { className: 'ctx-cache-ttl-pill text-mono', hidden: true },
      [createSvgIcon('clock', { size: 10 }), ctxCachePillTextEl]
    );

    const ctxCapSpan = h('span', { className: 'ctx-header-cap', text: '0 / 256.0k' });
    const ctxSummarySep = h('span', { className: 'ctx-header-sep', text: ' ' });
    const ctxPctSpan = h('span', { className: 'ctx-header-pct', text: '(0%)' });
    bindSubEditable(ctxCapSpan, 'capacity');
    bindSubEditable(ctxPctSpan, 'pct');
    const ctxSummaryText = h('span', { className: 'text-mono' }, [
      ctxCapSpan,
      ctxSummarySep,
      ctxPctSpan,
    ]);
    const panelTitleEl = h('span', { className: 'panel-title' }, [
      titleIconEl,
      titleTextEl,
      ctxAgentBadge,
      ctxCachePillEl,
    ]);
    const panelMetaEl = h('span', { className: 'panel-meta' }, [ctxSummaryText]);
    const panelHeaderEl = h('div', { className: 'panel-header' }, [panelTitleEl, panelMetaEl]);

    const channelDefByKey = new Map(CTX_CHANNEL_DEFS.map((ch) => [ch.key, ch]));
    let latestCtxSnapshot = {};
    let latestLimitTokens = 256000;
    let activeLegendEntry = null;
    let activePopoverKind = null;
    let activePopoverKey = '';
    let activePopoverSig = '';
    let activeDetailScrollbar = null;
    let legendOpenTimer = null;
    let ctxPanel = null;

    const destroyActiveDetailScrollbar = () => {
      if (activeDetailScrollbar) {
        activeDetailScrollbar.destroy();
        activeDetailScrollbar = null;
      }
    };

    const cancelLegendOpenIntent = () => {
      if (legendOpenTimer) {
        clearTimeout(legendOpenTimer);
        legendOpenTimer = null;
      }
    };

    const clearActiveLegendHighlight = () => {
      cancelLegendOpenIntent();
      destroyActiveDetailScrollbar();
      if (activeLegendEntry) {
        patchClasses(activeLegendEntry.labelEl, { 'is-detail-hover': false });
        activeLegendEntry = null;
      }
      activePopoverKind = null;
      activePopoverKey = '';
      activePopoverSig = '';
    };

    const hoverPopover = enableRichHover
      ? createHoverPopover({
          getHostEl: () => ctxPanel,
          className: 'ctx-hover-popover',
          onCleanup,
          onHide: clearActiveLegendHighlight,
        })
      : null;

    const getChannelDetails = (chKey) => {
      const raw = latestCtxSnapshot?.channelDetails?.[chKey];
      return Array.isArray(raw) && raw.length > 0 ? raw : null;
    };

    const showSegmentHover = (segMeta, slotEl, ev = null) => {
      if (!hoverPopover || !segMeta?.isActive) return;
      const ch = channelDefByKey.get(segMeta.key);
      if (!ch) return;
      cancelLegendOpenIntent();
      if (activeLegendEntry) {
        patchClasses(activeLegendEntry.labelEl, { 'is-detail-hover': false });
        activeLegendEntry = null;
      }
      const details = getChannelDetails(ch.key);
      const pointerX = Number.isFinite(Number(ev?.clientX)) ? Number(ev.clientX) : null;
      const nextSig = `seg|${buildCtxDetailSig(ch.key, segMeta.val, segMeta.pct, details, getEffectiveLocale())}`;
      if (hoverPopover.isOpen() && hoverPopover.getAnchorEl() === slotEl && nextSig === activePopoverSig) {
        if (pointerX !== null) hoverPopover.reposition(pointerX);
        return;
      }
      activePopoverKind = 'segment';
      activePopoverKey = ch.key;
      activePopoverSig = nextSig;
      destroyActiveDetailScrollbar();
      hoverPopover.show({
        anchorEl: slotEl,
        contentNodes: buildCtxSegmentHoverContent({
          ch,
          val: segMeta.val,
          pct: segMeta.pct,
          details,
        }),
        interactive: false,
        pointerX,
        preferAbove: true,
        align: 'center',
        gap: 6,
        extraClasses: { 'is-rich-detail': false },
      });
    };

    const showLegendHover = (entry) => {
      if (!hoverPopover || !entry) return;
      const val = entry.ch.getValue(latestCtxSnapshot);
      const details = val > 0 ? getChannelDetails(entry.ch.key) : null;
      const hasDetails = Boolean(details && details.length > 0);
      if (!hasDetails) {
        if (hoverPopover.getAnchorEl() === entry.labelEl) {
          hoverPopover.hide();
        }
        return;
      }
      const pct = latestLimitTokens > 0 ? Math.min(100, (val / latestLimitTokens) * 100) : 0;
      const nextSig = `legend|${buildCtxDetailSig(entry.ch.key, val, pct, details, getEffectiveLocale())}`;
      if (activeLegendEntry && activeLegendEntry !== entry) {
        patchClasses(activeLegendEntry.labelEl, { 'is-detail-hover': false });
      }
      activeLegendEntry = entry;
      patchClasses(entry.labelEl, { 'is-detail-hover': true });
      if (
        hoverPopover.isOpen() &&
        hoverPopover.getAnchorEl() === entry.labelEl &&
        nextSig === activePopoverSig
      ) {
        hoverPopover.cancelClose();
        return;
      }
      activePopoverKind = 'legend';
      activePopoverKey = entry.ch.key;
      activePopoverSig = nextSig;
      destroyActiveDetailScrollbar();
      const built = buildCtxLegendHoverContent({
        ch: entry.ch,
        val,
        pct,
        details,
      });
      activeDetailScrollbar = built.scrollbar;
      hoverPopover.show({
        anchorEl: entry.labelEl,
        contentNodes: built.nodes,
        interactive: true,
        preferAbove: true,
        align: 'left',
        gap: 6,
        maxHeight: 240,
        extraClasses: { 'is-rich-detail': true },
      });
      activeDetailScrollbar.refresh({ sync: true });
      activeDetailScrollbar.refresh();
    };

    const scheduleLegendHover = (entry) => {
      if (!hoverPopover || !entry) return;
      const val = entry.ch.getValue(latestCtxSnapshot);
      const details = val > 0 ? getChannelDetails(entry.ch.key) : null;
      if (!details || details.length === 0) return;
      cancelLegendOpenIntent();
      // 若浮窗已展开（切换不同项）或处于无布局引擎测试环境，立即响应；首次划过文字加 65ms 防误触延迟
      const hasLiveLayout =
        typeof window !== 'undefined' &&
        typeof window.getComputedStyle === 'function' &&
        typeof entry.labelEl.getBoundingClientRect === 'function';
      if (hoverPopover.isOpen() || !hasLiveLayout) {
        showLegendHover(entry);
        return;
      }
      legendOpenTimer = setTimeout(() => {
        legendOpenTimer = null;
        showLegendHover(entry);
      }, 65);
    };

    const ctxSegmentBar = ContextSegmentMeter({
      context: {},
      ...(hoverPopover
        ? {
            onSegmentEnter: (segMeta, slotEl, ev) => showSegmentHover(segMeta, slotEl, ev),
            onSegmentMove: (segMeta, slotEl, ev) => {
              if (
                hoverPopover.isOpen() &&
                hoverPopover.getAnchorEl() === slotEl &&
                Number.isFinite(Number(ev?.clientX))
              ) {
                hoverPopover.reposition(Number(ev.clientX));
              }
            },
            onSegmentLeave: (slotEl) => {
              if (hoverPopover.getAnchorEl() === slotEl) {
                hoverPopover.hide();
              }
            },
          }
        : {}),
    });
    bindSubEditable(ctxSegmentBar.el, 'bar');

    const ctxPillGroup = h('div', { className: 'ctx-pill-group' });
    const ctxInspectorBar = h(
      'div',
      { className: 'ctx-inspector-bar', hidden: true },
      [ctxPillGroup]
    );

    const ctxChannels = CTX_CHANNEL_DEFS.map((ch, idx) => {
      const swatchEl = h('span', { className: `swatch ${ch.segClass}` });
      const labelEl = h('span', { className: 'legend-label', text: ch.label });
      const valEl = h('strong', { className: 'legend-val text-mono', text: '0' });
      const pctEl = h('span', { className: 'legend-pct text-mono', hidden: true });
      const itemEl = h('div', { className: 'legend-item', 'data-ch-key': ch.key }, [
        h('span', { className: 'legend-left' }, [swatchEl, labelEl]),
        h('span', { className: 'legend-right' }, [valEl, pctEl]),
      ]);
      const entry = { ch, defaultOrder: idx, swatchEl, labelEl, valEl, pctEl, itemEl };
      bindSubEditable(itemEl, 'legendItem', () => ({ channelKey: ch.key, label: ch.label }));
      if (hoverPopover) {
        // 严格仅在文字标签本身触发，避免经过整行空白区域误弹出遮挡界面
        labelEl.addEventListener?.('mouseenter', () => {
          scheduleLegendHover(entry);
        });
        labelEl.addEventListener?.('mouseleave', () => {
          cancelLegendOpenIntent();
          if (hoverPopover.getAnchorEl() === labelEl) {
            hoverPopover.scheduleHide(140);
          }
        });
      }
      return entry;
    });

    // Optional Free channel row in detailed mode
    const freeDetailedCh = {
      key: 'free',
      labelKey: 'ctx.ch.free',
      get label() {
        return t('ctx.ch.free');
      },
      segClass: 'seg-free',
      getValue: (c, lim) => Math.max(0, Number(lim || 0) - Number(c?.totalTokens || 0)),
    };
    const freeSwatchEl = h('span', { className: 'swatch seg-free' });
    const freeLabelEl = h('span', { className: 'legend-label', text: t('ctx.ch.free') });
    const freeValEl = h('strong', { className: 'legend-val text-mono', text: '0' });
    const freePctEl = h('span', { className: 'legend-pct text-mono', hidden: true });
    const freeItemEl = h(
      'div',
      { className: 'legend-item is-free-item', 'data-ch-key': 'free', hidden: true },
      [
        h('span', { className: 'legend-left' }, [freeSwatchEl, freeLabelEl]),
        h('span', { className: 'legend-right' }, [freeValEl, freePctEl]),
      ]
    );
    bindSubEditable(freeItemEl, 'legendItem', () => ({ channelKey: 'free', label: t('ctx.ch.free') }));

    const ctxLegendGrid = h(
      'div',
      { className: 'ctx-legend-grid' },
      ctxChannels.map((entry) => entry.itemEl)
    );
    let lastLegendOrderSig = ctxChannels.map((entry) => entry.ch.key).join(',');
    let lastLocale = getEffectiveLocale();

    const restoreBarEl = previewEditable
      ? h('div', { className: 'canvas-sub-restore-bar', hidden: true })
      : null;

    const children = [panelHeaderEl];
    if (interactiveInspector || hoverInteractive || preview) {
      children.push(ctxInspectorBar);
    }
    children.push(ctxSegmentBar.el, ctxLegendGrid);
    if (restoreBarEl) {
      children.push(restoreBarEl);
    }
    if (hoverPopover) {
      children.push(hoverPopover.el);
    }

    ctxPanel = h('section', { className: 'panel ctx-panel' }, children);

    let latestData = null;
    let ctxPillsExpanded = false;
    let isCollapsingCtxPills = false;
    let ctxCollapseTimer = null;
    let cacheTickTimer = null;
    let lastCascadeId = '';
    let cachedBarWidth = 0;

    function stopCacheTicker() {
      if (cacheTickTimer) {
        clearInterval(cacheTickTimer);
        cacheTickTimer = null;
      }
    }

    function syncPromptCachePill(data, { showHeader, isMainScope } = {}) {
      const promptCache = data?.activeConversation?.promptCache || null;
      const ev = evaluatePromptCacheStatus(promptCache, data?.settings);
      const visible =
        Boolean(showHeader) &&
        Boolean(isMainScope) &&
        ev.enabled &&
        (ev.state === 'warm' || ev.state === 'expiring' || ev.state === 'expired');
      patchAttr(ctxCachePillEl, 'hidden', !visible);
      if (!visible) {
        stopCacheTicker();
        return false;
      }
      const remText = formatPromptCacheCountdown(ev.remainingSec);
      const pillLabel =
        ev.state === 'expired'
          ? t('ctx.cacheExpired')
          : ev.state === 'expiring'
            ? t('ctx.cacheExpiring', { time: remText })
            : t('ctx.cacheWarm', { time: remText });
      const ttlLabel = formatPromptCacheCountdown(ev.ttlSec);
      const elapsedLabel = formatPromptCacheCountdown(ev.elapsedSec);
      const tipText = t('ctx.cacheTooltip', {
        model: ev.modelLabel || ev.modelFamily || t('fmt.unknownModel'),
        ttl: ttlLabel,
        elapsed: elapsedLabel,
      });
      patchText(ctxCachePillTextEl, pillLabel);
      patchAttr(ctxCachePillEl, 'title', tipText);
      patchClasses(ctxCachePillEl, {
        'is-warm': ev.state === 'warm',
        'is-expiring': ev.state === 'expiring',
        'is-expired': ev.state === 'expired',
      });
      const shouldTick = !preview && (ev.state === 'warm' || ev.state === 'expiring');
      if (shouldTick && !cacheTickTimer) {
        cacheTickTimer = setInterval(() => {
          if (!latestData) {
            stopCacheTicker();
            return;
          }
          const curScope = resolveScopedConversation(latestData, 'all', getCtxAgentId());
          const curMain = !curScope.ctxAgent || Boolean(curScope.ctxAgent.isMain);
          const curCfg = resolveEffectiveModuleConfigs(widgetMode, latestData.settings).context;
          syncPromptCachePill(latestData, {
            showHeader: curCfg.showHeader !== false,
            isMainScope: curMain,
          });
        }, 1000);
      } else if (!shouldTick) {
        stopCacheTicker();
      }
      return true;
    }

    function clearCtxExpandAnim() {
      if (ctxCollapseTimer) {
        clearTimeout(ctxCollapseTimer);
        ctxCollapseTimer = null;
      }
      isCollapsingCtxPills = false;
      ctxInspectorBar.ontransitionend = null;
      ctxInspectorBar.style.height = '';
      ctxInspectorBar.style.overflow = '';
      ctxInspectorBar.style.transition = '';
      for (const child of ctxPillGroup.children) {
        child.onanimationend = null;
        patchClasses(child, {
          'is-pill-entering': false,
          'is-pill-collapsing': false,
        });
      }
    }

    function update({ data } = {}) {
      latestData = data || null;
      const curLocale = getEffectiveLocale();
      patchText(titleTextEl, t('module.context'));

      if (!data) {
        stopCacheTicker();
        patchAttr(ctxCachePillEl, 'hidden', true);
        hoverPopover?.hide();
        if (curLocale !== lastLocale) {
          lastLocale = curLocale;
          for (const entry of ctxChannels) {
            patchText(entry.labelEl, entry.ch.label);
          }
        }
        return;
      }

      let availRowWidth = CTX_DEFAULT_BAR_WIDTH_PX;
      if (interactiveInspector || hoverInteractive) {
        const measuredWidth =
          ctxInspectorBar.clientWidth || (ctxPanel.clientWidth ? ctxPanel.clientWidth - 24 : 0);
        if (measuredWidth > 160) {
          cachedBarWidth = measuredWidth;
        }
        availRowWidth = cachedBarWidth > 160 ? cachedBarWidth : CTX_DEFAULT_BAR_WIDTH_PX;

        const currentCascadeId = data.activeConversation?.cascadeId || '';
        if (currentCascadeId && currentCascadeId !== lastCascadeId) {
          if (lastCascadeId) {
            clearCtxExpandAnim();
            ctxPillsExpanded = false;
          }
          lastCascadeId = currentCascadeId;
        }
      }

      const {
        hasSubagents,
        effectiveCtxScope,
        agents,
        aggregated,
        scopedConv,
        ctxAgent,
      } = resolveScopedConversation(data, 'all', getCtxAgentId());

      const active = scopedConv || data.activeConversation || {};
      const ctx = ctxAgent?.context || active.context || {};

      const cfg = resolveEffectiveModuleConfigs(widgetMode, data.settings).context;
      const channelColors = data.settings?.contextChannelColors || {};
      const showHeader = cfg.showHeader !== false;
      const showTitle = showHeader && cfg.showTitle !== false;
      const showAgentBadge = showHeader && cfg.showAgentBadge !== false && hasSubagents && Boolean(ctxAgent);
      const showCapacity = cfg.showCapacity !== false;
      const showPct = cfg.showPct !== false;
      const showBar = cfg.showBar !== false;
      const showAgentPills = (interactiveInspector || hoverInteractive || preview) && cfg.showAgentPills !== false;
      const legendMode = singleSlot
        ? resolveCapsuleSlotConfig('context', data.settings).hoverLegendMode
        : cfg.legendMode || 'detailed';
      const hiddenChannelSet = new Set(Array.isArray(cfg.hiddenChannels) ? cfg.hiddenChannels : []);

      patchAttr(titleIconEl, 'hidden', !showTitle);
      patchAttr(titleTextEl, 'hidden', !showTitle);
      patchAttr(ctxAgentBadge, 'hidden', !showAgentBadge);
      if (showAgentBadge) {
        const badgeCls = getAgentBadgeClass(ctxAgent.index || 0, Boolean(ctxAgent.isMain));
        patchAttr(
          ctxAgentBadge,
          'class',
          previewEditable ? `agent-badge ${badgeCls} is-canvas-sub-editable` : `agent-badge ${badgeCls}`
        );
        const badgeFullText = formatAgentLabel(ctxAgent);
        patchText(ctxAgentBadge, badgeFullText);
        if (interactiveInspector) {
          patchAttr(ctxAgentBadge, 'title', badgeFullText);
        }
      }

      const isMainScope = !ctxAgent || Boolean(ctxAgent.isMain);
      const showCachePill = syncPromptCachePill(data, { showHeader, isMainScope });

      const showInlineMeta = showHeader && (showCapacity || showPct);
      patchAttr(panelMetaEl, 'hidden', !showInlineMeta);
      patchAttr(panelTitleEl, 'hidden', !showTitle && !showAgentBadge && !showCachePill);
      patchAttr(
        panelHeaderEl,
        'hidden',
        !showHeader || (!showTitle && !showAgentBadge && !showCachePill && !showInlineMeta)
      );
      patchClasses(ctxPanel, {
        'is-headerless': !showHeader,
      });

      if (interactiveInspector || hoverInteractive || preview) {
        const shouldShowBarPills = showAgentPills && hasSubagents;
        patchAttr(ctxInspectorBar, 'hidden', !shouldShowBarPills);
        if (!shouldShowBarPills && isCollapsingCtxPills) {
          clearCtxExpandAnim();
        }
        if (shouldShowBarPills && ctxAgent && !isCollapsingCtxPills) {
          const activeBadgeText = formatAgentBadgeText({
            agentKind:
              aggregated?.activeAgentKind ||
              (!aggregated?.activeAgentId || aggregated.activeAgentId === 'main'
                ? 'main'
                : 'subagent'),
            agentOrdinal: Number(aggregated?.activeAgentOrdinal || 0),
            isMain: !aggregated?.activeAgentId || aggregated.activeAgentId === 'main',
            badgeText: aggregated?.activeAgentBadge,
          });

          const pillItems = [
            {
              key: 'auto',
              label: t('ctx.followActive', { badge: activeBadgeText }),
              title: t('ctx.followActiveTitle'),
              isActive: effectiveCtxScope === 'auto',
              mode: 'ctx-only',
            },
          ];

          const allAgentPills = agents.map((ag) => {
            const agPct = ag.context?.usedPct ?? 0;
            const agModelDisplay = resolveModelDisplayInfo(ag, data.settings, {
              fallback: t('fmt.unknownModel'),
            }).text;
            const badgeLabel = formatAgentBadgeText(ag);
            return {
              key: ag.agentId,
              label: `${badgeLabel} ${agPct}%`,
              title: `${formatAgentLabel(ag)} (${agModelDisplay} · ${t('header.convMetaSteps', { count: ag.stepCount || 0 })})`,
              isActive: effectiveCtxScope === ag.agentId,
              mode: 'ctx-only',
            };
          });

          const firstPillWidth =
            pillItems.length > 0 ? estimateCtxPillWidth(pillItems[0].label) : 0;
          const totalAllWidth = allAgentPills.reduce(
            (sum, p) => sum + CTX_PILL_GAP_PX + estimateCtxPillWidth(p.label),
            firstPillWidth
          );
          const needsCollapse = totalAllWidth > availRowWidth && allAgentPills.length > 2;

          if (needsCollapse && !ctxPillsExpanded) {
            const toggleSample = t('ctx.expandMore', { count: allAgentPills.length });
            const toggleReservePx = CTX_PILL_GAP_PX + estimateCtxPillWidth(toggleSample, true);
            let usedW = firstPillWidth;
            let fitCount = 0;
            for (let i = 0; i < allAgentPills.length; i += 1) {
              const pw = CTX_PILL_GAP_PX + estimateCtxPillWidth(allAgentPills[i].label);
              if (fitCount >= 1 && usedW + pw + toggleReservePx > availRowWidth) {
                break;
              }
              usedW += pw;
              fitCount += 1;
            }
            const maxKeep = Math.max(1, allAgentPills.length - 2);
            const maxCollapsedCount = Math.max(1, Math.min(maxKeep, fitCount));
            const visibleAgentPills = allAgentPills.slice(0, maxCollapsedCount);
            const activeHiddenPill = allAgentPills
              .slice(maxCollapsedCount)
              .find((p) => p.isActive);
            if (activeHiddenPill) {
              if (visibleAgentPills.length >= 2) {
                visibleAgentPills[visibleAgentPills.length - 1] = activeHiddenPill;
              } else {
                visibleAgentPills.push(activeHiddenPill);
              }
            }
            const hiddenCount = allAgentPills.length - visibleAgentPills.length;
            pillItems.push(...visibleAgentPills, {
              key: '__toggle_more__',
              label: t('ctx.expandMore', { count: hiddenCount }),
              title: t('ctx.expandMoreTitle', { count: allAgentPills.length - 1 }),
              isActive: false,
              isMoreToggle: true,
              isExpanded: false,
              mode: 'toggle-expand',
            });
          } else {
            pillItems.push(...allAgentPills);
            if (needsCollapse) {
              pillItems.push({
                key: '__toggle_more__',
                label: t('ctx.collapse'),
                title: t('ctx.collapseTitle'),
                isActive: false,
                isMoreToggle: true,
                isExpanded: true,
                mode: 'toggle-expand',
              });
            }
          }

          patchKeyedList(ctxPillGroup, pillItems, {
            keyFn: (item) => item.key,
            sigFn: (item) =>
              `${item.key}:${item.label}:${item.isActive}:${item.isMoreToggle}:${Boolean(item.isExpanded)}:${item.mode}:${item.title}`,
            createRow: () => {
              const labelSpan = h('span', { className: 'ctx-pill-label' });
              const chevronEl = createSvgIcon('chevron-down', {
                size: 11,
                className: 'ctx-toggle-chevron',
              });
              patchAttr(chevronEl, 'hidden', true);
              const btn = h('button', { type: 'button', className: 'ctx-agent-pill' }, [
                labelSpan,
                chevronEl,
              ]);
              return { el: btn, refs: { btn, labelSpan, chevronEl } };
            },
            updateRow: (refs, item) => {
              patchText(refs.labelSpan, item.label);
              patchAttr(refs.chevronEl, 'hidden', !item.isMoreToggle);
              patchAttr(refs.btn, 'title', item.title);
              patchAttr(refs.btn, 'data-pill-key', item.key);
              patchClasses(refs.btn, {
                'is-active': item.isActive,
                'is-more-toggle': Boolean(item.isMoreToggle),
                'is-expanded': Boolean(item.isExpanded),
                'is-pill-collapsing': false,
              });
              refs.btn.onclick = () => {
                if (item.mode === 'toggle-expand') {
                  const startH = Number(ctxInspectorBar.offsetHeight || 0);
                  const deferToOuterMorph = Boolean(
                    ctxInspectorBar.closest?.('.wm-hover-tip.is-above')
                  );
                  clearCtxExpandAnim();
                  if (deferToOuterMorph || !(startH > 0)) {
                    ctxPillsExpanded = !ctxPillsExpanded;
                    if (latestData) update({ data: latestData });
                    onLayoutChange?.();
                    return;
                  }

                  if (!ctxPillsExpanded) {
                    const prevKeys = new Set(
                      Array.from(ctxPillGroup.children, (el) => el.getAttribute?.('data-pill-key') || '')
                    );
                    ctxPillsExpanded = true;
                    if (latestData) update({ data: latestData });
                    const endH = Number(ctxPillGroup.offsetHeight || 0);
                    for (const child of ctxPillGroup.children) {
                      const k = child.getAttribute?.('data-pill-key') || '';
                      if (k && k !== '__toggle_more__' && !prevKeys.has(k)) {
                        patchClasses(child, { 'is-pill-entering': true });
                        child.onanimationend = () => {
                          child.onanimationend = null;
                          patchClasses(child, { 'is-pill-entering': false });
                        };
                      }
                    }
                    if (endH > startH + 1) {
                      onLayoutChange?.({ innerAnimStart: true });
                      ctxInspectorBar.style.height = `${startH}px`;
                      ctxInspectorBar.style.overflow = 'hidden';
                      void ctxInspectorBar.offsetHeight;
                      ctxInspectorBar.style.transition =
                        'height 220ms cubic-bezier(0.16, 1, 0.3, 1)';
                      ctxInspectorBar.style.height = `${endH}px`;
                      const finishExpand = () => {
                        clearCtxExpandAnim();
                        onLayoutChange?.({ alreadyAnimated: true });
                      };
                      ctxInspectorBar.ontransitionend = (ev) => {
                        if (
                          ev?.target === ctxInspectorBar &&
                          (!ev.propertyName || ev.propertyName === 'height')
                        ) {
                          finishExpand();
                        }
                      };
                      ctxCollapseTimer = setTimeout(finishExpand, 260);
                    } else {
                      onLayoutChange?.();
                    }
                  } else {
                    const firstPill = ctxPillGroup.children[0] || null;
                    const firstTop = Number(firstPill?.offsetTop || 0);
                    let firstRowH = Number(firstPill?.offsetHeight || 20);
                    for (const child of ctxPillGroup.children) {
                      const top = Number(child.offsetTop || 0);
                      if (top <= firstTop + 4) {
                        const bottom = top - firstTop + Number(child.offsetHeight || 0);
                        if (bottom > firstRowH) firstRowH = bottom;
                      }
                    }
                    const targetH = Math.max(18, firstRowH);
                    onLayoutChange?.({ innerAnimStart: true });
                    ctxPillsExpanded = false;
                    isCollapsingCtxPills = true;
                    patchClasses(refs.btn, { 'is-expanded': false });
                    for (const child of ctxPillGroup.children) {
                      if (Number(child.offsetTop || 0) > firstTop + 4) {
                        patchClasses(child, { 'is-pill-collapsing': true });
                      }
                    }
                    ctxInspectorBar.style.height = `${startH}px`;
                    ctxInspectorBar.style.overflow = 'hidden';
                    void ctxInspectorBar.offsetHeight;
                    ctxInspectorBar.style.transition =
                      'height 200ms cubic-bezier(0.16, 1, 0.3, 1)';
                    ctxInspectorBar.style.height = `${targetH}px`;
                    const finishCollapse = () => {
                      clearCtxExpandAnim();
                      if (latestData) update({ data: latestData });
                      onLayoutChange?.({ alreadyAnimated: true });
                    };
                    ctxInspectorBar.ontransitionend = (ev) => {
                      if (
                        ev?.target === ctxInspectorBar &&
                        (!ev.propertyName || ev.propertyName === 'height')
                      ) {
                        finishCollapse();
                      }
                    };
                    ctxCollapseTimer = setTimeout(finishCollapse, 240);
                  }
                } else {
                  setCtxAgentId(item.key);
                }
              };
            },
          });
        }
      }

      const limitTokens = Number(ctx.compactionLimitTokens || ctx.limitTokens || 256000);
      const totalTokens = Number(ctx.totalTokens || 0);
      const usedPct =
        limitTokens > 0 ? Math.min(100, +((totalTokens / limitTokens) * 100).toFixed(1)) : 0;
      latestCtxSnapshot = ctx;
      latestLimitTokens = limitTokens;
      const ctxStage = resolveMetricStageStyle('context', usedPct, data.settings);
      const ctxToneCls = ctxStage.toneClass || '';

      patchAttr(ctxSummaryText, 'class', ctxToneCls ? `text-mono ${ctxToneCls}` : 'text-mono');
      applyStageColorVars(ctxSummaryText, ctxStage.customHex);
      patchAttr(ctxCapSpan, 'hidden', !showCapacity);
      patchAttr(ctxSummarySep, 'hidden', !(showCapacity && showPct));
      patchAttr(ctxPctSpan, 'hidden', !showPct);
      patchText(ctxCapSpan, `${formatTokens(totalTokens)} / ${formatTokens(limitTokens)}`);
      patchText(ctxPctSpan, showCapacity ? `(${usedPct}%)` : `${usedPct}%`);

      patchAttr(ctxSegmentBar.el, 'hidden', !showBar);
      ctxSegmentBar.setProps({
        context: { ...ctx, limitTokens, usedPct },
        channelColors,
      });

      const hideLegend = legendMode === 'hidden';
      const isVerticalList = legendMode === 'detailed_list' || legendMode === 'grouped';
      patchAttr(ctxLegendGrid, 'hidden', hideLegend);
      patchClasses(ctxLegendGrid, {
        'is-vertical-list': isVerticalList,
      });

      if (!hideLegend) {
        const showLegendPct = Boolean(cfg.showLegendPct);
        const localeChanged = curLocale !== lastLocale;
        lastLocale = curLocale;
        const scored = ctxChannels.map((entry) => {
          const val = entry.ch.getValue(ctx);
          const pctText = showLegendPct ? formatContextLegendPct(val, limitTokens) : '';
          const hasDetails =
            enableRichHover &&
            val > 0 &&
            Array.isArray(ctx.channelDetails?.[entry.ch.key]) &&
            ctx.channelDetails[entry.ch.key].length > 0;
          const isChHidden =
            hiddenChannelSet.has(entry.ch.key) || (Boolean(cfg.hideZeroChannels) && val <= 0);
          if (localeChanged) {
            patchText(entry.labelEl, entry.ch.label);
          }
          patchAttr(entry.itemEl, 'hidden', isChHidden);
          patchClasses(entry.labelEl, { 'has-detail': hasDetails });
          patchText(entry.valEl, formatTokens(val));
          patchText(entry.pctEl, pctText);
          patchAttr(entry.pctEl, 'hidden', !pctText);
          applyContextChannelColorVar(entry.swatchEl, channelColors[entry.ch.key] || '');
          return { entry, val };
        });
        scored.sort((a, b) => b.val - a.val || a.entry.defaultOrder - b.entry.defaultOrder);
        const nextLegendOrderSig = scored.map((x) => x.entry.ch.key).join(',');
        const showFreeRow =
          isVerticalList && Boolean(cfg.showFreeChannel) && !hiddenChannelSet.has('free');
        if (nextLegendOrderSig !== lastLegendOrderSig) {
          lastLegendOrderSig = nextLegendOrderSig;
          for (const { entry } of scored) {
            ctxLegendGrid.appendChild(entry.itemEl);
          }
        }
        if (showFreeRow) {
          const freeVal = freeDetailedCh.getValue(ctx, limitTokens);
          const freePctText = showLegendPct ? formatContextLegendPct(freeVal, limitTokens) : '';
          patchAttr(freeItemEl, 'hidden', false);
          if (freeItemEl.parentNode !== ctxLegendGrid) {
            ctxLegendGrid.appendChild(freeItemEl);
          } else if (ctxLegendGrid.lastChild !== freeItemEl) {
            ctxLegendGrid.appendChild(freeItemEl);
          }
          patchText(freeLabelEl, freeDetailedCh.label);
          patchText(freeValEl, formatTokens(freeVal));
          patchText(freePctEl, freePctText);
          patchAttr(freePctEl, 'hidden', !freePctText);
          applyContextChannelColorVar(freeSwatchEl, channelColors.free || '');
        } else {
          patchAttr(freeItemEl, 'hidden', true);
          if (freeItemEl.parentNode === ctxLegendGrid) {
            ctxLegendGrid.removeChild(freeItemEl);
          }
        }
      } else {
        lastLocale = curLocale;
      }

      if (enableRichHover) {
        if (hoverPopover?.isOpen() && activePopoverKind === 'legend' && activeLegendEntry) {
          showLegendHover(activeLegendEntry);
        } else if (hoverPopover?.isOpen() && activePopoverKind === 'segment' && activePopoverKey) {
          const ch = channelDefByKey.get(activePopoverKey);
          const anchor = hoverPopover.getAnchorEl();
          if (ch && anchor) {
            const val = ch.getValue(ctx);
            const pct = limitTokens > 0 ? Math.min(100, (val / limitTokens) * 100) : 0;
            if (val > 0) {
              showSegmentHover({ key: ch.key, val, pct, isActive: true }, anchor);
            } else {
              hoverPopover.hide();
            }
          }
        }
      }

      if (restoreBarEl && onRestoreSubElement) {
        const restoreItems = [];
        if (cfg.showHeader === false) {
          restoreItems.push({ key: 'showHeader', label: t('settings.str.subHeaderBar') });
        } else {
          if (cfg.showTitle === false) {
            restoreItems.push({ key: 'showTitle', label: t('settings.str.subTitle') });
          }
          if (hasSubagents && cfg.showAgentBadge === false) {
            restoreItems.push({ key: 'showAgentBadge', label: t('settings.str.ctxAgentBadge') });
          }
        }
        if (cfg.showCapacity === false) {
          restoreItems.push({ key: 'showCapacity', label: t('settings.str.ctxCapacity') });
        }
        if (cfg.showPct === false) {
          restoreItems.push({ key: 'showPct', label: t('settings.str.ctxPct') });
        }
        if (cfg.showBar === false) {
          restoreItems.push({ key: 'showBar', label: t('settings.str.ctxBar') });
        }
        if (hasSubagents && cfg.showAgentPills === false) {
          restoreItems.push({ key: 'showAgentPills', label: t('settings.str.ctxAgentPills') });
        }
        if (legendMode === 'hidden') {
          restoreItems.push({ key: 'legendMode', label: t('settings.str.ctxLegendMode') });
        }
        for (const chKey of hiddenChannelSet) {
          if (chKey === 'free' && !isVerticalList) continue;
          const def = channelDefByKey.get(chKey);
          restoreItems.push({
            key: `ch:${chKey}`,
            restoreKey: 'channel',
            extra: { channelKey: chKey },
            label: def ? def.label : t('ctx.ch.free'),
          });
        }
        patchAttr(restoreBarEl, 'hidden', restoreItems.length === 0);
        patchKeyedList(restoreBarEl, restoreItems, {
          keyFn: (it) => it.key,
          sigFn: (it) => `${it.key}:${it.label}`,
          createRow: () => {
            const txt = h('span');
            const rowRefs = { btn: null, txt, item: null };
            const btn = h(
              'button',
              {
                type: 'button',
                className: 'canvas-sub-restore-chip',
                onClick: (e) => {
                  e?.stopPropagation?.();
                  if (rowRefs.item) {
                    onRestoreSubElement(
                      rowRefs.item.restoreKey || rowRefs.item.key,
                      rowRefs.item.extra || {}
                    );
                  }
                },
              },
              [createSvgIcon('plus', { size: 10 }), txt]
            );
            rowRefs.btn = btn;
            return { el: btn, refs: rowRefs };
          },
          updateRow: (refs, it) => {
            refs.item = it;
            patchText(refs.txt, it.label);
          },
        });
      }
    }

    let ro = null;
    if (interactiveInspector && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        if (!isVisibleFn()) return;
        const nextW =
          ctxInspectorBar.clientWidth || (ctxPanel.clientWidth ? ctxPanel.clientWidth - 24 : 0);
        if (nextW > 160 && Math.abs(nextW - cachedBarWidth) >= 6) {
          cachedBarWidth = nextW;
          if (latestData?.activeConversation?.hasSubagents) {
            update({ data: latestData });
          }
        }
      });
      ro.observe(ctxPanel);
    }

    onCleanup(() => {
      stopCacheTicker();
      cancelLegendOpenIntent();
      destroyActiveDetailScrollbar();
      clearCtxExpandAnim();
      if (ro) ro.disconnect();
      ctxSegmentBar.destroy();
    });

    return {
      el: ctxPanel,
      refs: {
        update,
        ctxSegmentBar,
        ctxCachePillEl,
        ...(hoverPopover ? { hoverPopoverEl: hoverPopover.el } : {}),
      },
    };
  },
});
