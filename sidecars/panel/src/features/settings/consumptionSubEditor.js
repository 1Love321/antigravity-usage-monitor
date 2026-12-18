/**
 * @fileoverview Sub-Element & Module Configuration Controller (`consumptionSubEditor.js`)
 * for `ConsumptionSettingsSection.js`.
 * Mirrors `moduleSubEditor.js` ergonomics:
 * - Module-level `⋮` menu (swap/remove module + headerless mode + full sub-element checklist + card preferences);
 * - Direct click inspection of any sub-element inside the top toolbar and all 7 consumption cards;
 * - One-click restore callbacks for inline dashed `+` chips.
 */

import {
  CONSUMPTION_HEATMAP_MODES,
  CONSUMPTION_MODELS_SORT_KEYS,
  CONSUMPTION_OTHER_SORT_KEYS,
  CONSUMPTION_RANKING_TAB_KEYS,
  CONSUMPTION_TIME_RANGE_KEYS,
  CONSUMPTION_TREND_THRESHOLD_MODES,
  normalizeConsumptionModuleConfigs,
  normalizeConsumptionTimeRanges,
  resolveEffectiveConsumptionModuleConfigs,
} from '../../../shared/settings-normalization.mjs';
import { h, patchClasses, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import {
  CONSUMPTION_TIME_RANGE_LABEL_KEYS,
  getConsumptionListLimitOptions,
} from '../../registries/consumptionRegistry.js';

function buildConsToggleRow(labelText, isOn, onToggle, disposers, preset = 'visibility') {
  const sw = ToggleSwitch({
    preset,
    ariaLabel: labelText,
    modelValue: isOn
      ? preset === 'visibility'
        ? 'show'
        : 'on'
      : preset === 'visibility'
        ? 'hide'
        : 'off',
    onUpdateModelValue: (val) => {
      onToggle(val === 'show' || val === 'on');
    },
  });
  disposers.push(() => sw.destroy());
  return h('div', { className: 'canvas-menu-section-row' }, [
    h('span', { className: 'canvas-menu-section-label', text: labelText }),
    sw.el,
  ]);
}

function buildConsSegRow(labelText, modelValue, options, onChange, disposers) {
  const seg = SegmentedControl({
    ariaLabel: labelText,
    modelValue,
    options,
    onUpdateModelValue: (val) => onChange(val),
  });
  disposers.push(() => seg.destroy());
  return h('div', { className: 'canvas-menu-section-row' }, [
    h('span', { className: 'canvas-menu-section-label', text: labelText }),
    seg.el,
  ]);
}

function buildConsCheckRow(labelText, isShown, onToggle, disabled = false) {
  let current = Boolean(isShown);
  const stateSpan = h('span', {
    className: 'canvas-menu-check-state',
    text: current ? t('settings.str.subShown') : t('settings.str.subHidden'),
  });
  const btn = h(
    'button',
    {
      type: 'button',
      className: current ? 'canvas-menu-check-btn is-shown' : 'canvas-menu-check-btn',
      disabled,
      onClick: (e) => {
        e.stopPropagation();
        if (btn.disabled) return;
        current = !current;
        patchText(stateSpan, current ? t('settings.str.subShown') : t('settings.str.subHidden'));
        patchClasses(btn, { 'is-shown': current });
        onToggle(current);
      },
    },
    [h('span', { text: labelText }), stateSpan]
  );
  return btn;
}

function getTrendThresholdOptions() {
  return CONSUMPTION_TREND_THRESHOLD_MODES.map((value) => ({
    value,
    label:
      value === 'line'
        ? t('settings.str.consTrendModeLine')
        : t('settings.str.consTrendModeAuto'),
  }));
}

function getHeatmapDefaultOptions() {
  const keys = {
    day: 'cons.hmModeDay',
    week: 'cons.hmModeWeek',
    month: 'cons.hmModeMonth',
    all: 'cons.hmModeAll',
  };
  return CONSUMPTION_HEATMAP_MODES.map((value) => ({
    value,
    label: t(keys[value] || 'cons.hmModeDay'),
  }));
}

function getRankTabLabel(tabKey) {
  if (tabKey === 'workspaces') return t('settings.str.consRankTabWorkspaces');
  if (tabKey === 'sessions') return t('cons.rankTabSessions');
  return t('cons.topModels');
}

function getModelsSortOptions() {
  const keys = {
    tokens: 'cons.modelsSortTokens',
    cost: 'cons.modelsSortCost',
    speed: 'cons.modelsSortSpeed',
    calls: 'cons.modelsSortCalls',
  };
  return CONSUMPTION_MODELS_SORT_KEYS.map((value) => ({ value, label: t(keys[value]) }));
}

function getOtherSortOptions() {
  const keys = {
    cost: 'cons.topConvsSortCost',
    tokens: 'cons.topConvsSortTokens',
  };
  return CONSUMPTION_OTHER_SORT_KEYS.map((value) => ({ value, label: t(keys[value]) }));
}

export function createConsumptionSubEditor({
  getDraft,
  commitModuleConfigs,
  commitTimeRanges,
  commitDefaultRange,
  slotMenu,
}) {
  function getEffective(modKey) {
    const eff = resolveEffectiveConsumptionModuleConfigs(getDraft() || {});
    return eff[modKey] || {};
  }

  function patchModuleConfig(modKey, updater) {
    const currentEffective = resolveEffectiveConsumptionModuleConfigs(getDraft() || {});
    const prevMod = currentEffective[modKey] || {};
    const nextMod = typeof updater === 'function' ? updater(prevMod) : { ...prevMod, ...updater };
    const nextAll = normalizeConsumptionModuleConfigs({
      ...currentEffective,
      [modKey]: nextMod,
    });
    commitModuleConfigs(nextAll);
  }

  function toggleTimeRangePreset(rangeKey, show) {
    const cur = normalizeConsumptionTimeRanges(getDraft()?.consumptionTimeRanges);
    if (show) {
      if (cur.includes(rangeKey)) return;
      commitTimeRanges([...cur, rangeKey]);
      return;
    }
    if (cur.length <= 1 || !cur.includes(rangeKey)) return;
    commitTimeRanges(cur.filter((k) => k !== rangeKey));
  }

  function buildTimeRangesChecklistSection() {
    const cur = normalizeConsumptionTimeRanges(getDraft()?.consumptionTimeRanges);
    const list = h(
      'div',
      { className: 'canvas-menu-check-list' },
      CONSUMPTION_TIME_RANGE_KEYS.map((rangeKey) => {
        const shown = cur.includes(rangeKey);
        const locked = shown && cur.length <= 1;
        return buildConsCheckRow(
          t(CONSUMPTION_TIME_RANGE_LABEL_KEYS[rangeKey] || 'cons.rangeAll'),
          shown,
          (on) => toggleTimeRangePreset(rangeKey, on),
          locked
        );
      })
    );
    return h('div', { className: 'canvas-menu-section' }, [
      h('span', {
        className: 'canvas-menu-section-label',
        text: t('settings.str.consTimeRangesLabel'),
      }),
      list,
    ]);
  }

  function buildOverviewModuleControls(disposers, isEmbedded = false) {
    const cfg = getEffective('overview');
    const tbCfg = getEffective('toolbar');
    const rows = [];
    if (!isEmbedded) {
      rows.push(
        buildConsToggleRow(
          t('settings.str.subHeaderBar'),
          cfg.showHeader !== false,
          (on) => patchModuleConfig('overview', { showHeader: on }),
          disposers
        )
      );
    }
    rows.push(
      buildConsToggleRow(
        t('settings.str.consSegBar'),
        cfg.showSegBar !== false,
        (on) => patchModuleConfig('overview', { showSegBar: on }),
        disposers
      ),
      buildConsToggleRow(
        t('settings.str.consToolbarDateSpan'),
        tbCfg.showDateSpan !== false,
        (on) => patchModuleConfig('toolbar', { showDateSpan: on }),
        disposers
      ),
      buildConsToggleRow(
        t('settings.str.consToolbarExport'),
        tbCfg.showExport !== false,
        (on) => patchModuleConfig('toolbar', { showExport: on }),
        disposers
      )
    );
    return [
      h('div', { className: 'canvas-menu-section' }, rows),
      buildTimeRangesChecklistSection(),
    ];
  }

  function openToolbarMenu(anchorEl) {
    if (!anchorEl) return;
    const disposers = [];
    const tbCfg = getEffective('toolbar');
    const rows = [
      buildConsToggleRow(
        t('settings.str.consToolbarDateSpan'),
        tbCfg.showDateSpan !== false,
        (on) => patchModuleConfig('toolbar', { showDateSpan: on }),
        disposers
      ),
      buildConsToggleRow(
        t('settings.str.consToolbarExport'),
        tbCfg.showExport !== false,
        (on) => patchModuleConfig('toolbar', { showExport: on }),
        disposers
      ),
    ];
    const rangesSec = buildTimeRangesChecklistSection();
    rangesSec.classList?.add?.('is-last');
    slotMenu.open({
      anchorEl,
      mode: 'inspect',
      align: 'right',
      wide: true,
      title: t('settings.str.consTimeRangesLabel'),
      beforeContent: [h('div', { className: 'canvas-menu-section' }, rows), rangesSec],
      canRemove: false,
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
      },
    });
  }

  function buildTrendModuleControls(disposers) {
    const cfg = getEffective('trend');
    const sec1 = h('div', { className: 'canvas-menu-section' }, [
      buildConsToggleRow(
        t('settings.str.subHeaderBar'),
        cfg.showHeader !== false,
        (on) => patchModuleConfig('trend', { showHeader: on }),
        disposers
      ),
      buildConsSegRow(
        t('settings.str.consTrendModeLabel'),
        cfg.heatmapThresholdMode || 'auto',
        getTrendThresholdOptions(),
        (val) => patchModuleConfig('trend', { heatmapThresholdMode: val }),
        disposers
      ),
      buildConsSegRow(
        t('settings.str.consHeatmapDefaultLabel'),
        cfg.defaultHeatmapMode || 'day',
        getHeatmapDefaultOptions(),
        (val) => patchModuleConfig('trend', { defaultHeatmapMode: val }),
        disposers
      ),
    ]);
    const checklist = h('div', { className: 'canvas-menu-check-list' }, [
      buildConsCheckRow(t('settings.str.subTitle'), cfg.showTitle !== false, (on) =>
        patchModuleConfig('trend', { showTitle: on })
      ),
      buildConsCheckRow(t('settings.str.consRangeBadge'), cfg.showRangeBadge !== false, (on) =>
        patchModuleConfig('trend', { showRangeBadge: on })
      ),
      buildConsCheckRow(t('settings.str.consTrendHint'), cfg.showHint !== false, (on) =>
        patchModuleConfig('trend', { showHint: on })
      ),
    ]);
    return [
      sec1,
      h('div', { className: 'canvas-menu-section' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('settings.str.subElementsList') }),
        checklist,
      ]),
    ];
  }

  function toggleRankingTab(tabKey, show) {
    patchModuleConfig('ranking', (prev) => {
      const cur = Array.isArray(prev.visibleTabs) ? [...prev.visibleTabs] : [...CONSUMPTION_RANKING_TAB_KEYS];
      let next;
      if (show) {
        if (!cur.includes(tabKey)) cur.push(tabKey);
        next = CONSUMPTION_RANKING_TAB_KEYS.filter((k) => cur.includes(k));
      } else {
        if (cur.length <= 1) return prev;
        next = cur.filter((k) => k !== tabKey);
      }
      const nextDefault = next.includes(prev.defaultTab) ? prev.defaultTab : next[0];
      return { ...prev, visibleTabs: next, defaultTab: nextDefault };
    });
  }

  function buildRankingModuleControls(disposers) {
    const cfg = getEffective('ranking');
    const visTabs = Array.isArray(cfg.visibleTabs) ? cfg.visibleTabs : [...CONSUMPTION_RANKING_TAB_KEYS];
    const sec1 = h('div', { className: 'canvas-menu-section' }, [
      buildConsToggleRow(
        t('settings.str.subHeaderBar'),
        cfg.showHeader !== false,
        (on) => patchModuleConfig('ranking', { showHeader: on }),
        disposers
      ),
      buildConsToggleRow(
        t('settings.str.consSortBar'),
        cfg.showSortBar !== false,
        (on) => patchModuleConfig('ranking', { showSortBar: on }),
        disposers
      ),
      buildConsSegRow(
        t('settings.str.consRankDefaultTab'),
        cfg.defaultTab || visTabs[0] || 'models',
        visTabs.map((k) => ({ value: k, label: getRankTabLabel(k) })),
        (val) => patchModuleConfig('ranking', { defaultTab: val }),
        disposers
      ),
      buildConsSegRow(
        t('settings.str.consModelsDefaultSort'),
        cfg.defaultModelsSort || 'tokens',
        getModelsSortOptions(),
        (val) => patchModuleConfig('ranking', { defaultModelsSort: val }),
        disposers
      ),
      buildConsSegRow(
        t('settings.str.consOtherDefaultSort'),
        cfg.defaultOtherSort || 'cost',
        getOtherSortOptions(),
        (val) => patchModuleConfig('ranking', { defaultOtherSort: val }),
        disposers
      ),
      buildConsSegRow(
        t('settings.str.consModelsLimitLabel'),
        String(cfg.modelsLimit ?? 5),
        getConsumptionListLimitOptions(),
        (val) => patchModuleConfig('ranking', { modelsLimit: Number(val) }),
        disposers
      ),
    ]);

    const tabsChecklist = h(
      'div',
      { className: 'canvas-menu-check-list' },
      CONSUMPTION_RANKING_TAB_KEYS.map((tabKey) => {
        const shown = visTabs.includes(tabKey);
        const locked = shown && visTabs.length <= 1;
        return buildConsCheckRow(getRankTabLabel(tabKey), shown, (on) => toggleRankingTab(tabKey, on), locked);
      })
    );

    const rowChecklist = h('div', { className: 'canvas-menu-check-list' }, [
      buildConsCheckRow(t('settings.str.consRowShare'), cfg.showSharePill !== false, (on) =>
        patchModuleConfig('ranking', { showSharePill: on })
      ),
      buildConsCheckRow(t('settings.str.consRowTokens'), cfg.showTotalTokens !== false, (on) =>
        patchModuleConfig('ranking', { showTotalTokens: on })
      ),
      buildConsCheckRow(t('settings.str.consRowCost'), cfg.showCost !== false, (on) =>
        patchModuleConfig('ranking', { showCost: on })
      ),
      buildConsCheckRow(t('settings.str.consSegBar'), cfg.showSegBar !== false, (on) =>
        patchModuleConfig('ranking', { showSegBar: on })
      ),
      buildConsCheckRow(t('settings.str.consRowTokenFoot'), cfg.showTokenFoot !== false, (on) =>
        patchModuleConfig('ranking', { showTokenFoot: on })
      ),
      buildConsCheckRow(t('settings.str.consRowPerfFoot'), cfg.showPerfFoot !== false, (on) =>
        patchModuleConfig('ranking', { showPerfFoot: on })
      ),
    ]);

    return [
      sec1,
      h('div', { className: 'canvas-menu-section' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('settings.str.consRankTabsLabel') }),
        tabsChecklist,
      ]),
      h('div', { className: 'canvas-menu-section' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('settings.str.subElementsList') }),
        rowChecklist,
      ]),
    ];
  }

  function buildCongestionModuleControls(disposers) {
    const cfg = getEffective('congestion');
    const sec1 = h('div', { className: 'canvas-menu-section' }, [
      buildConsToggleRow(
        t('settings.str.subHeaderBar'),
        cfg.showHeader !== false,
        (on) => patchModuleConfig('congestion', { showHeader: on }),
        disposers
      ),
      buildConsSegRow(
        t('settings.str.consRadarLimitLabel'),
        String(cfg.modelsLimit ?? 5),
        getConsumptionListLimitOptions(),
        (val) => patchModuleConfig('congestion', { modelsLimit: Number(val) }),
        disposers
      ),
    ]);
    const checklist = h('div', { className: 'canvas-menu-check-list' }, [
      buildConsCheckRow(t('settings.str.subTitle'), cfg.showTitle !== false, (on) =>
        patchModuleConfig('congestion', { showTitle: on })
      ),
      buildConsCheckRow(t('settings.str.consRangeBadge'), cfg.showRangeBadge !== false, (on) =>
        patchModuleConfig('congestion', { showRangeBadge: on })
      ),
      buildConsCheckRow(t('settings.str.consRadarLegend'), cfg.showLegend !== false, (on) =>
        patchModuleConfig('congestion', { showLegend: on })
      ),
      buildConsCheckRow(t('settings.str.consRadarColHeader'), cfg.showColHeader !== false, (on) =>
        patchModuleConfig('congestion', { showColHeader: on })
      ),
      buildConsCheckRow(t('settings.str.consRadarBaselineCol'), cfg.showBaselineCol !== false, (on) =>
        patchModuleConfig('congestion', { showBaselineCol: on })
      ),
    ]);
    return [
      sec1,
      h('div', { className: 'canvas-menu-section' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('settings.str.subElementsList') }),
        checklist,
      ]),
    ];
  }

  function buildSourcesModuleControls(disposers) {
    const cfg = getEffective('sources');
    const sec1 = h('div', { className: 'canvas-menu-section' }, [
      buildConsToggleRow(
        t('settings.str.subHeaderBar'),
        cfg.showHeader !== false,
        (on) => patchModuleConfig('sources', { showHeader: on }),
        disposers
      ),
    ]);
    const checklist = h('div', { className: 'canvas-menu-check-list' }, [
      buildConsCheckRow(t('settings.str.subTitle'), cfg.showTitle !== false, (on) =>
        patchModuleConfig('sources', { showTitle: on })
      ),
      buildConsCheckRow(t('settings.str.consHoverHint'), cfg.showHint !== false, (on) =>
        patchModuleConfig('sources', { showHint: on })
      ),
      buildConsCheckRow(t('settings.str.consRowShare'), cfg.showSharePill !== false, (on) =>
        patchModuleConfig('sources', { showSharePill: on })
      ),
      buildConsCheckRow(t('settings.str.consRowTokens'), cfg.showTotalTokens !== false, (on) =>
        patchModuleConfig('sources', { showTotalTokens: on })
      ),
      buildConsCheckRow(t('settings.str.consRowCost'), cfg.showCost !== false, (on) =>
        patchModuleConfig('sources', { showCost: on })
      ),
      buildConsCheckRow(t('settings.str.consSegBar'), cfg.showSegBar !== false, (on) =>
        patchModuleConfig('sources', { showSegBar: on })
      ),
      buildConsCheckRow(t('settings.str.consSourceCalls'), cfg.showCalls !== false, (on) =>
        patchModuleConfig('sources', { showCalls: on })
      ),
    ]);
    return [
      sec1,
      h('div', { className: 'canvas-menu-section' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('settings.str.subElementsList') }),
        checklist,
      ]),
    ];
  }

  function buildMonthlyModuleControls(disposers) {
    const cfg = getEffective('monthly');
    const sec1 = h('div', { className: 'canvas-menu-section' }, [
      buildConsToggleRow(
        t('settings.str.subHeaderBar'),
        cfg.showHeader !== false,
        (on) => patchModuleConfig('monthly', { showHeader: on }),
        disposers
      ),
    ]);
    const checklist = h('div', { className: 'canvas-menu-check-list' }, [
      buildConsCheckRow(t('settings.str.subTitle'), cfg.showTitle !== false, (on) =>
        patchModuleConfig('monthly', { showTitle: on })
      ),
      buildConsCheckRow(t('settings.str.consMonthlyYear'), cfg.showYearBadge !== false, (on) =>
        patchModuleConfig('monthly', { showYearBadge: on })
      ),
      buildConsCheckRow(t('settings.str.consHoverHint'), cfg.showHint !== false, (on) =>
        patchModuleConfig('monthly', { showHint: on })
      ),
      buildConsCheckRow(t('settings.str.consMonthlyTopCost'), cfg.showTopCost !== false, (on) =>
        patchModuleConfig('monthly', { showTopCost: on })
      ),
      buildConsCheckRow(t('settings.str.consMonthlyBottomTokens'), cfg.showBottomTokens !== false, (on) =>
        patchModuleConfig('monthly', { showBottomTokens: on })
      ),
    ]);
    return [
      sec1,
      h('div', { className: 'canvas-menu-section' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('settings.str.subElementsList') }),
        checklist,
      ]),
    ];
  }

  function buildSafetyModuleControls(disposers) {
    const cfg = getEffective('safety');
    const sec1 = h('div', { className: 'canvas-menu-section' }, [
      buildConsToggleRow(
        t('settings.str.subHeaderBar'),
        cfg.showHeader !== false,
        (on) => patchModuleConfig('safety', { showHeader: on }),
        disposers
      ),
    ]);
    const checklist = h('div', { className: 'canvas-menu-check-list' }, [
      buildConsCheckRow(t('settings.str.subTitle'), cfg.showTitle !== false, (on) =>
        patchModuleConfig('safety', { showTitle: on })
      ),
      buildConsCheckRow(t('settings.str.consRangeBadge'), cfg.showRangeBadge !== false, (on) =>
        patchModuleConfig('safety', { showRangeBadge: on })
      ),
      buildConsCheckRow(t('settings.str.consSafetyAlert'), cfg.showAlertBanner !== false, (on) =>
        patchModuleConfig('safety', { showAlertBanner: on })
      ),
      buildConsCheckRow(t('settings.str.consSafetyBottomRow'), cfg.showBottomRow !== false, (on) =>
        patchModuleConfig('safety', { showBottomRow: on })
      ),
      buildConsCheckRow(t('settings.str.consSegBar'), cfg.showSegBar !== false, (on) =>
        patchModuleConfig('safety', { showSegBar: on })
      ),
    ]);
    return [
      sec1,
      h('div', { className: 'canvas-menu-section' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('settings.str.subElementsList') }),
        checklist,
      ]),
    ];
  }

  function openModuleMenu({
    moduleKey,
    anchorEl,
    modules,
    minModules = 1,
    allModuleOptions,
    onSelectModule,
    onRemoveModule,
  }) {
    const disposers = [];
    let afterContent = null;
    const isOverviewEmbedded = Array.isArray(modules) && modules[0] === 'overview';
    if (moduleKey === 'overview') afterContent = buildOverviewModuleControls(disposers, isOverviewEmbedded);
    else if (moduleKey === 'trend') afterContent = buildTrendModuleControls(disposers);
    else if (moduleKey === 'ranking') afterContent = buildRankingModuleControls(disposers);
    else if (moduleKey === 'congestion') afterContent = buildCongestionModuleControls(disposers);
    else if (moduleKey === 'sources') afterContent = buildSourcesModuleControls(disposers);
    else if (moduleKey === 'monthly') afterContent = buildMonthlyModuleControls(disposers);
    else if (moduleKey === 'safety') afterContent = buildSafetyModuleControls(disposers);

    slotMenu.open({
      anchorEl,
      mode: 'replace',
      align: 'right',
      wide: Boolean(afterContent),
      title: t('settings.str.canvasSwitchModuleTitle'),
      currentValue: moduleKey,
      items: modules,
      options: allModuleOptions,
      afterContent,
      canRemove: modules.length > minModules,
      minRemoveHint: t('settings.slot.minReached', { min: minModules }),
      onSelect: onSelectModule,
      onRemove: onRemoveModule,
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
      },
    });
  }

  function openSubElementMenu(moduleKey, subPartKey, anchorEl) {
    if (!anchorEl) return;
    const disposers = [];
    const beforeContent = [];
    let title = '';
    let onRemove = null;

    if (moduleKey === 'toolbar') {
      if (subPartKey === 'dateSpan') {
        title = t('settings.str.consToolbarDateSpan');
        onRemove = () => patchModuleConfig('toolbar', { showDateSpan: false });
      } else if (subPartKey === 'export') {
        title = t('settings.str.consToolbarExport');
        onRemove = () => patchModuleConfig('toolbar', { showExport: false });
      }
    } else if (moduleKey === 'overview') {
      if (subPartKey === 'header') {
        title = t('settings.str.subHeaderBar');
        onRemove = () => patchModuleConfig('overview', { showHeader: false });
      } else if (subPartKey === 'segBar') {
        title = t('settings.str.consSegBar');
        onRemove = () => patchModuleConfig('overview', { showSegBar: false });
      }
    } else if (moduleKey === 'trend') {
      const cfg = getEffective('trend');
      if (subPartKey === 'title') {
        title = t('settings.str.subTitle');
        beforeContent.push(
          h('div', { className: 'canvas-menu-section is-last' }, [
            buildConsToggleRow(
              t('settings.str.subHeaderBar'),
              cfg.showHeader !== false,
              (on) => patchModuleConfig('trend', { showHeader: on }),
              disposers
            ),
          ])
        );
        onRemove = () => patchModuleConfig('trend', { showTitle: false });
      } else if (subPartKey === 'rangeBadge') {
        title = t('settings.str.consRangeBadge');
        onRemove = () => patchModuleConfig('trend', { showRangeBadge: false });
      } else if (subPartKey === 'hint') {
        title = t('settings.str.consTrendHint');
        onRemove = () => patchModuleConfig('trend', { showHint: false });
      } else if (subPartKey === 'chart') {
        title = t('cons.trendTitle');
        beforeContent.push(
          h('div', { className: 'canvas-menu-section is-last' }, [
            buildConsSegRow(
              t('settings.str.consTrendModeLabel'),
              cfg.heatmapThresholdMode || 'auto',
              getTrendThresholdOptions(),
              (val) => patchModuleConfig('trend', { heatmapThresholdMode: val }),
              disposers
            ),
            buildConsSegRow(
              t('settings.str.consHeatmapDefaultLabel'),
              cfg.defaultHeatmapMode || 'day',
              getHeatmapDefaultOptions(),
              (val) => patchModuleConfig('trend', { defaultHeatmapMode: val }),
              disposers
            ),
          ])
        );
      }
    } else if (moduleKey === 'ranking') {
      const cfg = getEffective('ranking');
      const visTabs = Array.isArray(cfg.visibleTabs) ? cfg.visibleTabs : [...CONSUMPTION_RANKING_TAB_KEYS];
      if (subPartKey === 'tabs') {
        title = t('settings.str.consRankTabsLabel');
        beforeContent.push(
          h('div', { className: 'canvas-menu-section' }, [
            buildConsToggleRow(
              t('settings.str.subHeaderBar'),
              cfg.showHeader !== false,
              (on) => patchModuleConfig('ranking', { showHeader: on }),
              disposers
            ),
            buildConsSegRow(
              t('settings.str.consRankDefaultTab'),
              cfg.defaultTab || visTabs[0] || 'models',
              visTabs.map((k) => ({ value: k, label: getRankTabLabel(k) })),
              (val) => patchModuleConfig('ranking', { defaultTab: val }),
              disposers
            ),
          ]),
          h('div', { className: 'canvas-menu-section is-last' }, [
            h(
              'div',
              { className: 'canvas-menu-check-list' },
              CONSUMPTION_RANKING_TAB_KEYS.map((tabKey) => {
                const shown = visTabs.includes(tabKey);
                const locked = shown && visTabs.length <= 1;
                return buildConsCheckRow(
                  getRankTabLabel(tabKey),
                  shown,
                  (on) => toggleRankingTab(tabKey, on),
                  locked
                );
              })
            ),
          ])
        );
      } else if (subPartKey === 'sortBar') {
        title = t('settings.str.consSortBar');
        beforeContent.push(
          h('div', { className: 'canvas-menu-section is-last' }, [
            buildConsSegRow(
              t('settings.str.consModelsDefaultSort'),
              cfg.defaultModelsSort || 'tokens',
              getModelsSortOptions(),
              (val) => patchModuleConfig('ranking', { defaultModelsSort: val }),
              disposers
            ),
            buildConsSegRow(
              t('settings.str.consOtherDefaultSort'),
              cfg.defaultOtherSort || 'cost',
              getOtherSortOptions(),
              (val) => patchModuleConfig('ranking', { defaultOtherSort: val }),
              disposers
            ),
          ])
        );
        onRemove = () => patchModuleConfig('ranking', { showSortBar: false });
      } else {
        const partMap = {
          sharePill: { field: 'showSharePill', label: t('settings.str.consRowShare') },
          totalTokens: { field: 'showTotalTokens', label: t('settings.str.consRowTokens') },
          cost: { field: 'showCost', label: t('settings.str.consRowCost') },
          segBar: { field: 'showSegBar', label: t('settings.str.consSegBar') },
          tokenFoot: { field: 'showTokenFoot', label: t('settings.str.consRowTokenFoot') },
          perfFoot: { field: 'showPerfFoot', label: t('settings.str.consRowPerfFoot') },
        };
        const meta = partMap[subPartKey];
        if (meta) {
          title = meta.label;
          onRemove = () => patchModuleConfig('ranking', { [meta.field]: false });
        }
      }
    } else if (moduleKey === 'congestion') {
      const cfg = getEffective('congestion');
      const map = {
        title: { field: 'showTitle', label: t('settings.str.subTitle'), withHeader: true },
        rangeBadge: { field: 'showRangeBadge', label: t('settings.str.consRangeBadge') },
        legend: { field: 'showLegend', label: t('settings.str.consRadarLegend') },
        colHeader: { field: 'showColHeader', label: t('settings.str.consRadarColHeader') },
        baselineCol: { field: 'showBaselineCol', label: t('settings.str.consRadarBaselineCol') },
      };
      const meta = map[subPartKey];
      if (meta) {
        title = meta.label;
        if (meta.withHeader) {
          beforeContent.push(
            h('div', { className: 'canvas-menu-section is-last' }, [
              buildConsToggleRow(
                t('settings.str.subHeaderBar'),
                cfg.showHeader !== false,
                (on) => patchModuleConfig('congestion', { showHeader: on }),
                disposers
              ),
            ])
          );
        }
        onRemove = () => patchModuleConfig('congestion', { [meta.field]: false });
      }
    } else if (moduleKey === 'sources') {
      const cfg = getEffective('sources');
      const map = {
        title: { field: 'showTitle', label: t('settings.str.subTitle'), withHeader: true },
        hint: { field: 'showHint', label: t('settings.str.consHoverHint') },
        sharePill: { field: 'showSharePill', label: t('settings.str.consRowShare') },
        totalTokens: { field: 'showTotalTokens', label: t('settings.str.consRowTokens') },
        cost: { field: 'showCost', label: t('settings.str.consRowCost') },
        segBar: { field: 'showSegBar', label: t('settings.str.consSegBar') },
        calls: { field: 'showCalls', label: t('settings.str.consSourceCalls') },
      };
      const meta = map[subPartKey];
      if (meta) {
        title = meta.label;
        if (meta.withHeader) {
          beforeContent.push(
            h('div', { className: 'canvas-menu-section is-last' }, [
              buildConsToggleRow(
                t('settings.str.subHeaderBar'),
                cfg.showHeader !== false,
                (on) => patchModuleConfig('sources', { showHeader: on }),
                disposers
              ),
            ])
          );
        }
        onRemove = () => patchModuleConfig('sources', { [meta.field]: false });
      }
    } else if (moduleKey === 'monthly') {
      const cfg = getEffective('monthly');
      const map = {
        title: { field: 'showTitle', label: t('settings.str.subTitle'), withHeader: true },
        yearBadge: { field: 'showYearBadge', label: t('settings.str.consMonthlyYear') },
        hint: { field: 'showHint', label: t('settings.str.consHoverHint') },
        topCost: { field: 'showTopCost', label: t('settings.str.consMonthlyTopCost') },
        bottomTokens: { field: 'showBottomTokens', label: t('settings.str.consMonthlyBottomTokens') },
      };
      const meta = map[subPartKey];
      if (meta) {
        title = meta.label;
        if (meta.withHeader) {
          beforeContent.push(
            h('div', { className: 'canvas-menu-section is-last' }, [
              buildConsToggleRow(
                t('settings.str.subHeaderBar'),
                cfg.showHeader !== false,
                (on) => patchModuleConfig('monthly', { showHeader: on }),
                disposers
              ),
            ])
          );
        }
        onRemove = () => patchModuleConfig('monthly', { [meta.field]: false });
      }
    } else if (moduleKey === 'safety') {
      const cfg = getEffective('safety');
      const map = {
        title: { field: 'showTitle', label: t('settings.str.subTitle'), withHeader: true },
        rangeBadge: { field: 'showRangeBadge', label: t('settings.str.consRangeBadge') },
        alertBanner: { field: 'showAlertBanner', label: t('settings.str.consSafetyAlert') },
        bottomRow: { field: 'showBottomRow', label: t('settings.str.consSafetyBottomRow') },
        segBar: { field: 'showSegBar', label: t('settings.str.consSegBar') },
      };
      const meta = map[subPartKey];
      if (meta) {
        title = meta.label;
        if (meta.withHeader) {
          beforeContent.push(
            h('div', { className: 'canvas-menu-section is-last' }, [
              buildConsToggleRow(
                t('settings.str.subHeaderBar'),
                cfg.showHeader !== false,
                (on) => patchModuleConfig('safety', { showHeader: on }),
                disposers
              ),
            ])
          );
        }
        onRemove = () => patchModuleConfig('safety', { [meta.field]: false });
      }
    }

    if (!title && !onRemove && beforeContent.length === 0) return;
    slotMenu.open({
      anchorEl,
      mode: 'inspect',
      align: 'left',
      wide: beforeContent.length > 0,
      title,
      beforeContent: beforeContent.length > 0 ? beforeContent : null,
      removeLabel: t('settings.slot.remove'),
      canRemove: Boolean(onRemove),
      onRemove,
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
      },
    });
  }

  function restoreSubElement(moduleKey, restoreKey, extra = {}) {
    if (moduleKey === 'toolbar') {
      if (restoreKey === 'showDateSpan' || restoreKey === 'showExport') {
        patchModuleConfig('toolbar', { [restoreKey]: true });
      } else if (restoreKey.startsWith('timeRange:') && extra.rangeKey) {
        const cur = normalizeConsumptionTimeRanges(getDraft()?.consumptionTimeRanges);
        if (!cur.includes(extra.rangeKey)) {
          commitTimeRanges([...cur, extra.rangeKey]);
        }
      }
      return;
    }
    if (moduleKey === 'ranking' && restoreKey.startsWith('tab:') && extra.tabKey) {
      toggleRankingTab(extra.tabKey, true);
      return;
    }
    if (typeof restoreKey === 'string' && restoreKey.startsWith('show')) {
      patchModuleConfig(moduleKey, { [restoreKey]: true });
    }
  }

  function openTimeRangeMenu(idx, rangeKey, anchorEl) {
    if (!anchorEl) return;
    const draft = getDraft() || {};
    const ranges = normalizeConsumptionTimeRanges(draft.consumptionTimeRanges);
    const defaultRange = draft.consumptionDefaultRange || 'last';
    const isCurrentDefault = defaultRange === rangeKey;
    const beforeContent = [];
    if (rangeKey !== 'custom') {
      beforeContent.push(
        h('div', { className: 'canvas-menu-section is-last' }, [
          buildConsCheckRow(
            t('settings.str.consSetAsDefaultRange'),
            isCurrentDefault,
            (on) => {
              commitDefaultRange(on ? rangeKey : 'last');
              slotMenu.close?.();
            }
          ),
        ])
      );
    }
    slotMenu.open({
      anchorEl,
      mode: 'inspect',
      align: 'left',
      wide: beforeContent.length > 0,
      title: t(CONSUMPTION_TIME_RANGE_LABEL_KEYS[rangeKey] || 'cons.rangeAll'),
      beforeContent: beforeContent.length > 0 ? beforeContent : null,
      removeLabel: t('settings.slot.remove'),
      canRemove: ranges.length > 1,
      minRemoveHint: t('settings.slot.minReached', { min: 1 }),
      onRemove: () => {
        if (ranges.length <= 1) return;
        commitTimeRanges(ranges.filter((_, i) => i !== idx));
      },
    });
  }

  return {
    openModuleMenu,
    openToolbarMenu,
    openSubElementMenu,
    restoreSubElement,
    openTimeRangeMenu,
  };
}
