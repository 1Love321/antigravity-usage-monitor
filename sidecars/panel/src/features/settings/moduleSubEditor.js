/**
 * @fileoverview Shared Sub-Element & Module Configuration Controller (`moduleSubEditor.js`)
 * used by both `HoverSettingsSection.js` and `OverviewSettingsSection.js`.
 * Drives:
 * - Module-level `⋮` menu (headerless, layout style, stage colors, hidden sub-element restore checklist, module swap/remove);
 * - Direct click inspection of any sub-element inside Context, Quotas, or Live Tasks preview cards;
 * - One-click restore callbacks for inline dashed `+` chips.
 */

import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import { StageRuleEditor } from '../../components/settings/StageRuleEditor.js';
import {
  CONTEXT_UI_CHANNEL_KEYS,
  QUOTA_LEGEND_ITEM_KEYS,
  normalizeContextChannelColors,
  normalizeMetricStageRules,
  normalizeModuleConfigs,
  resolveEffectiveModuleConfigs,
} from '../../../shared/settings-normalization.mjs';

const CTX_CHANNEL_LABEL_KEYS = Object.freeze({
  assistant: 'ctx.ch.assistant',
  toolResults: 'ctx.ch.toolResults',
  userInput: 'ctx.ch.userInput',
  subagent: 'ctx.ch.subagent',
  checkpoint: 'ctx.ch.checkpoint',
  systemPrompt: 'ctx.ch.systemPrompt',
  systemTools: 'ctx.ch.systemTools',
  mcpTools: 'ctx.ch.mcpTools',
  skills: 'ctx.ch.skills',
  userRules: 'ctx.ch.userRules',
  free: 'ctx.ch.free',
});

const QUOTA_LEGEND_LABEL_KEYS = Object.freeze({
  actual: 'quota.legendActual',
  safety: 'quota.legendSafety',
  external: 'quota.legendExternal',
  reserved: 'quota.legendReserved',
});

function buildToggleRow(labelText, isOn, onToggle, disposers, preset = 'visibility') {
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

function getContextLegendModeOptions() {
  return [
    { value: 'detailed', label: t('settings.str.ctxLegendDetailed') },
    { value: 'detailed_list', label: t('settings.str.ctxLegendDetailedList') },
    { value: 'hidden', label: t('settings.str.hide') },
  ];
}

function buildSegRow(labelText, modelValue, options, onChange, disposers) {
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

function buildCheckToggleRow(labelText, isShown, onToggle) {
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
      onClick: (e) => {
        e.stopPropagation();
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

export function createModuleSubEditor({
  mode = 'overview',
  getDraft,
  commitModuleConfigs,
  previewStageRule = null,
  commitStageRule,
  previewChannelColor = null,
  commitChannelColor,
  slotMenu,
}) {
  function getEffectiveConfig(moduleKey) {
    const draft = getDraft() || {};
    const effective = resolveEffectiveModuleConfigs(mode, draft);
    return effective[moduleKey] || {};
  }

  function patchModuleConfig(moduleKey, updater) {
    const draft = getDraft() || {};
    const currentEffective = resolveEffectiveModuleConfigs(mode, draft);
    const prevMod = currentEffective[moduleKey] || {};
    const nextMod = typeof updater === 'function' ? updater(prevMod) : { ...prevMod, ...updater };
    const nextAll = normalizeModuleConfigs({
      ...currentEffective,
      [moduleKey]: nextMod,
    });
    commitModuleConfigs(nextAll);
  }

  function updateStageFamily(family, nextRuleOrNull, { preview = false } = {}) {
    const draft = getDraft() || {};
    const nextRules = { ...(draft.metricStageRules || {}) };
    if (!nextRuleOrNull) {
      delete nextRules[family];
    } else {
      nextRules[family] = nextRuleOrNull;
    }
    const normalized = normalizeMetricStageRules(nextRules);
    if (preview) {
      previewStageRule?.(normalized);
    } else {
      commitStageRule(normalized);
    }
  }

  function updateChannelColor(channelKey, nextHexOrEmpty, { preview = false } = {}) {
    const draft = getDraft() || {};
    const nextColors = { ...(draft.contextChannelColors || {}) };
    if (!nextHexOrEmpty) {
      delete nextColors[channelKey];
    } else {
      nextColors[channelKey] = nextHexOrEmpty;
    }
    const normalized = normalizeContextChannelColors(nextColors);
    if (preview) {
      previewChannelColor?.(normalized);
    } else {
      commitChannelColor(normalized);
    }
  }

  function buildContextModuleControls(disposers) {
    const cfg = getEffectiveConfig('context');
    const initialLegendMode = cfg.legendMode || 'detailed';
    const showFreeRowEl = buildToggleRow(
      t('settings.str.ctxShowFree'),
      Boolean(cfg.showFreeChannel),
      (on) => patchModuleConfig('context', { showFreeChannel: on }),
      disposers,
      'enable'
    );
    patchAttr(showFreeRowEl, 'hidden', initialLegendMode !== 'detailed_list');

    const sec1 = h('div', { className: 'canvas-menu-section' }, [
      buildToggleRow(
        t('settings.str.subHeaderBar'),
        cfg.showHeader !== false,
        (on) => patchModuleConfig('context', { showHeader: on }),
        disposers
      ),
      buildSegRow(
        t('settings.str.ctxLegendMode'),
        initialLegendMode,
        getContextLegendModeOptions(),
        (val) => {
          patchAttr(showFreeRowEl, 'hidden', val !== 'detailed_list');
          patchModuleConfig('context', { legendMode: val });
          slotMenu?.refreshLayout?.();
        },
        disposers
      ),
      buildToggleRow(
        t('settings.str.ctxHideZero'),
        Boolean(cfg.hideZeroChannels),
        (on) => patchModuleConfig('context', { hideZeroChannels: on }),
        disposers,
        'enable'
      ),
      buildToggleRow(
        t('settings.str.ctxShowLegendPct'),
        Boolean(cfg.showLegendPct),
        (on) => patchModuleConfig('context', { showLegendPct: on }),
        disposers,
        'enable'
      ),
      showFreeRowEl,
    ]);

    const checklist = h('div', { className: 'canvas-menu-check-list' }, [
      buildCheckToggleRow(t('settings.str.subTitle'), cfg.showTitle !== false, (on) =>
        patchModuleConfig('context', { showTitle: on })
      ),
      buildCheckToggleRow(t('settings.str.ctxAgentBadge'), cfg.showAgentBadge !== false, (on) =>
        patchModuleConfig('context', { showAgentBadge: on })
      ),
      buildCheckToggleRow(t('settings.str.ctxCapacity'), cfg.showCapacity !== false, (on) =>
        patchModuleConfig('context', { showCapacity: on })
      ),
      buildCheckToggleRow(t('settings.str.ctxPct'), cfg.showPct !== false, (on) =>
        patchModuleConfig('context', { showPct: on })
      ),
      buildCheckToggleRow(t('settings.str.ctxBar'), cfg.showBar !== false, (on) =>
        patchModuleConfig('context', { showBar: on })
      ),
      buildCheckToggleRow(t('settings.str.ctxAgentPills'), cfg.showAgentPills !== false, (on) =>
        patchModuleConfig('context', { showAgentPills: on })
      ),
    ]);

    const hiddenChannels = Array.isArray(cfg.hiddenChannels) ? cfg.hiddenChannels : [];
    for (const chKey of hiddenChannels) {
      checklist.appendChild(
        buildCheckToggleRow(t(CTX_CHANNEL_LABEL_KEYS[chKey] || 'ctx.ch.assistant'), false, (on) => {
          if (on) {
            patchModuleConfig('context', (prev) => ({
              ...prev,
              hiddenChannels: (prev.hiddenChannels || []).filter((k) => k !== chKey),
            }));
          }
        })
      );
    }

    const sec2 = h('div', { className: 'canvas-menu-section' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('settings.str.subElementsList') }),
      checklist,
    ]);

    const stageEd = StageRuleEditor({
      family: 'context',
      title: t('settings.str.stageContextTitle'),
      metricStageRules: getDraft()?.metricStageRules,
      onPreview: (rule) => updateStageFamily('context', rule, { preview: true }),
      onChange: (rule) => updateStageFamily('context', rule),
      onResize: () => slotMenu.refreshLayout?.(),
    });
    disposers.push(() => stageEd.destroy());

    return [sec1, sec2, stageEd.el];
  }

  function buildQuotaModuleControls(disposers) {
    const cfg = getEffectiveConfig('quotas');
    const sec1 = h('div', { className: 'canvas-menu-section' }, [
      buildToggleRow(
        t('settings.str.subHeaderBar'),
        cfg.showHeader !== false,
        (on) => patchModuleConfig('quotas', { showHeader: on }),
        disposers
      ),
      buildSegRow(
        t('settings.str.quotaRowStyle'),
        cfg.rowStyle || 'bar',
        [
          { value: 'bar', label: t('settings.str.quotaStyleBar') },
          { value: 'ring', label: t('settings.str.quotaStyleRing') },
        ],
        (val) => patchModuleConfig('quotas', { rowStyle: val }),
        disposers
      ),
      buildToggleRow(
        t('settings.str.quotaShowReservedBar'),
        cfg.showReservedBar !== false,
        (on) => patchModuleConfig('quotas', { showReservedBar: on }),
        disposers
      ),
      buildToggleRow(
        t('settings.str.quotaShowLegend'),
        cfg.showLegend !== false,
        (on) => patchModuleConfig('quotas', { showLegend: on }),
        disposers
      ),
    ]);

    const hiddenLegendSet = new Set(Array.isArray(cfg.hiddenLegendItems) ? cfg.hiddenLegendItems : []);
    const hiddenWindows = Array.isArray(cfg.hiddenWindows) ? cfg.hiddenWindows : [];

    const checklist = h('div', { className: 'canvas-menu-check-list' }, [
      buildCheckToggleRow(t('settings.str.subTitle'), cfg.showTitle !== false, (on) =>
        patchModuleConfig('quotas', { showTitle: on })
      ),
      buildCheckToggleRow(t('settings.str.quotaRateHelp'), cfg.showRateHelp !== false, (on) =>
        patchModuleConfig('quotas', { showRateHelp: on })
      ),
      buildCheckToggleRow(t('settings.str.quotaTierBadge'), cfg.showTierBadge !== false, (on) =>
        patchModuleConfig('quotas', { showTierBadge: on })
      ),
      buildCheckToggleRow(t('settings.str.quotaUsage'), cfg.showUsage !== false, (on) =>
        patchModuleConfig('quotas', { showUsage: on })
      ),
      buildCheckToggleRow(t('settings.str.quotaResetTime'), cfg.showResetTime !== false, (on) =>
        patchModuleConfig('quotas', { showResetTime: on })
      ),
      buildCheckToggleRow(t('settings.str.quotaPct'), cfg.showPct !== false, (on) =>
        patchModuleConfig('quotas', { showPct: on })
      ),
    ]);

    for (const lgKey of QUOTA_LEGEND_ITEM_KEYS) {
      if (hiddenLegendSet.has(lgKey)) {
        checklist.appendChild(
          buildCheckToggleRow(t(QUOTA_LEGEND_LABEL_KEYS[lgKey]), false, (on) => {
            if (on) {
              patchModuleConfig('quotas', (prev) => ({
                ...prev,
                hiddenLegendItems: (prev.hiddenLegendItems || []).filter((k) => k !== lgKey),
              }));
            }
          })
        );
      }
    }

    for (const winId of hiddenWindows) {
      checklist.appendChild(
        buildCheckToggleRow(t('settings.str.quotaRestoreWin', { name: winId }), false, (on) => {
          if (on) {
            patchModuleConfig('quotas', (prev) => ({
              ...prev,
              hiddenWindows: (prev.hiddenWindows || []).filter((k) => k !== winId),
            }));
          }
        })
      );
    }

    const sec2 = h('div', { className: 'canvas-menu-section' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('settings.str.subElementsList') }),
      checklist,
    ]);

    const stageEd = StageRuleEditor({
      family: 'quota',
      title: t('settings.str.stageQuotaTitle'),
      metricStageRules: getDraft()?.metricStageRules,
      onPreview: (rule) => updateStageFamily('quota', rule, { preview: true }),
      onChange: (rule) => updateStageFamily('quota', rule),
      onResize: () => slotMenu.refreshLayout?.(),
    });
    disposers.push(() => stageEd.destroy());

    return [sec1, sec2, stageEd.el];
  }

  function buildLiveTasksModuleControls() {
    const cfg = getEffectiveConfig('live_tasks');
    const checklist = h('div', { className: 'canvas-menu-check-list' }, [
      buildCheckToggleRow(t('settings.str.liveShowTitle'), cfg.showTitle !== false, (on) =>
        patchModuleConfig('live_tasks', { showTitle: on })
      ),
      buildCheckToggleRow(t('settings.str.liveShowTimer'), cfg.showTimer !== false, (on) =>
        patchModuleConfig('live_tasks', { showTimer: on })
      ),
      buildCheckToggleRow(t('settings.str.liveShowMainAction'), cfg.showMainAction !== false, (on) =>
        patchModuleConfig('live_tasks', { showMainAction: on })
      ),
      buildCheckToggleRow(t('settings.str.liveShowTaskSteps'), cfg.showTaskSteps !== false, (on) =>
        patchModuleConfig('live_tasks', { showTaskSteps: on })
      ),
      buildCheckToggleRow(t('settings.str.liveShowSubagents'), cfg.showSubagents !== false, (on) =>
        patchModuleConfig('live_tasks', { showSubagents: on })
      ),
    ]);
    return [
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
    if (moduleKey === 'context') {
      afterContent = buildContextModuleControls(disposers);
    } else if (moduleKey === 'quotas') {
      afterContent = buildQuotaModuleControls(disposers);
    } else if (moduleKey === 'live_tasks') {
      afterContent = buildLiveTasksModuleControls();
    }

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

  function openSubElementMenu(moduleKey, subPartKey, anchorEl, extra = {}) {
    if (!anchorEl) return;
    const disposers = [];
    const beforeContent = [];
    let title = '';
    let onRemove = null;
    let removeLabel = t('settings.slot.remove');

    if (moduleKey === 'context') {
      const cfg = getEffectiveConfig('context');
      if (subPartKey === 'title') {
        title = t('settings.str.subTitle');
        beforeContent.push(
          h('div', { className: 'canvas-menu-section is-last' }, [
            buildToggleRow(
              t('settings.str.subHeaderBar'),
              cfg.showHeader !== false,
              (on) => patchModuleConfig('context', { showHeader: on }),
              disposers
            ),
          ])
        );
        onRemove = () => patchModuleConfig('context', { showTitle: false });
      } else if (subPartKey === 'agentBadge') {
        title = t('settings.str.ctxAgentBadge');
        onRemove = () => patchModuleConfig('context', { showAgentBadge: false });
      } else if (subPartKey === 'capacity') {
        title = t('settings.str.ctxCapacity');
        onRemove = () => patchModuleConfig('context', { showCapacity: false });
      } else if (subPartKey === 'pct') {
        title = t('settings.str.ctxPct');
        const stageEd = StageRuleEditor({
          family: 'context',
          standalone: true,
          title: t('settings.str.stageContextTitle'),
          metricStageRules: getDraft()?.metricStageRules,
          onPreview: (rule) => updateStageFamily('context', rule, { preview: true }),
          onChange: (rule) => updateStageFamily('context', rule),
          onResize: () => slotMenu.refreshLayout?.(),
        });
        disposers.push(() => stageEd.destroy());
        beforeContent.push(stageEd.el);
        onRemove = () => patchModuleConfig('context', { showPct: false });
      } else if (subPartKey === 'bar') {
        title = t('settings.str.ctxBar');
        onRemove = () => patchModuleConfig('context', { showBar: false });
      } else if (subPartKey === 'agentPills') {
        title = t('settings.str.ctxAgentPills');
        onRemove = () => patchModuleConfig('context', { showAgentPills: false });
      } else if (subPartKey === 'legendItem') {
        const chKey = String(extra.channelKey || '');
        const isDetailedChannel = CONTEXT_UI_CHANNEL_KEYS.includes(chKey);
        title = extra.label || t(CTX_CHANNEL_LABEL_KEYS[chKey] || 'settings.str.ctxLegendMode');
        beforeContent.push(
          h('div', { className: 'canvas-menu-section' }, [
            buildSegRow(
              t('settings.str.ctxLegendMode'),
              cfg.legendMode || 'detailed',
              getContextLegendModeOptions(),
              (val) => patchModuleConfig('context', { legendMode: val }),
              disposers
            ),
            buildToggleRow(
              t('settings.str.ctxHideZero'),
              Boolean(cfg.hideZeroChannels),
              (on) => patchModuleConfig('context', { hideZeroChannels: on }),
              disposers,
              'enable'
            ),
            buildToggleRow(
              t('settings.str.ctxShowLegendPct'),
              Boolean(cfg.showLegendPct),
              (on) => patchModuleConfig('context', { showLegendPct: on }),
              disposers,
              'enable'
            ),
          ])
        );
        if (isDetailedChannel) {
          const chColorEd = StageRuleEditor({
            channelKey: chKey,
            standalone: true,
            title: t('settings.str.ctxColorTitle'),
            currentColor: getDraft()?.contextChannelColors?.[chKey] || '',
            onPreview: (hex) => updateChannelColor(chKey, hex, { preview: true }),
            onChange: (hex) => updateChannelColor(chKey, hex),
            onResize: () => slotMenu.refreshLayout?.(),
          });
          disposers.push(() => chColorEd.destroy());
          beforeContent.push(chColorEd.el);
          onRemove = () => {
            if (chKey === 'free') {
              patchModuleConfig('context', { showFreeChannel: false });
            } else {
              patchModuleConfig('context', (prev) => ({
                ...prev,
                hiddenChannels: Array.from(new Set([...(prev.hiddenChannels || []), chKey])),
              }));
            }
          };
        } else {
          onRemove = () => {
            if (chKey === 'free') {
              patchModuleConfig('context', { showFreeChannel: false });
            } else {
              patchModuleConfig('context', { legendMode: 'hidden' });
            }
          };
        }
      }
    } else if (moduleKey === 'quotas') {
      const cfg = getEffectiveConfig('quotas');
      if (subPartKey === 'title') {
        title = t('settings.str.subTitle');
        beforeContent.push(
          h('div', { className: 'canvas-menu-section is-last' }, [
            buildToggleRow(
              t('settings.str.subHeaderBar'),
              cfg.showHeader !== false,
              (on) => patchModuleConfig('quotas', { showHeader: on }),
              disposers
            ),
          ])
        );
        onRemove = () => patchModuleConfig('quotas', { showTitle: false });
      } else if (subPartKey === 'rateHelp') {
        title = t('settings.str.quotaRateHelp');
        onRemove = () => patchModuleConfig('quotas', { showRateHelp: false });
      } else if (subPartKey === 'tierBadge') {
        title = t('settings.str.quotaTierBadge');
        onRemove = () => patchModuleConfig('quotas', { showTierBadge: false });
      } else if (subPartKey === 'usage') {
        title = t('settings.str.quotaUsage');
        onRemove = () => patchModuleConfig('quotas', { showUsage: false });
      } else if (subPartKey === 'resetTime') {
        title = t('settings.str.quotaResetTime');
        onRemove = () => patchModuleConfig('quotas', { showResetTime: false });
      } else if (subPartKey === 'pct') {
        title = t('settings.str.quotaPct');
        beforeContent.push(
          h('div', { className: 'canvas-menu-section' }, [
            buildSegRow(
              t('settings.str.quotaRowStyle'),
              cfg.rowStyle || 'bar',
              [
                { value: 'bar', label: t('settings.str.quotaStyleBar') },
                { value: 'ring', label: t('settings.str.quotaStyleRing') },
              ],
              (val) => patchModuleConfig('quotas', { rowStyle: val }),
              disposers
            ),
          ])
        );
        const stageEd = StageRuleEditor({
          family: 'quota',
          standalone: true,
          title: t('settings.str.stageQuotaTitle'),
          metricStageRules: getDraft()?.metricStageRules,
          onPreview: (rule) => updateStageFamily('quota', rule, { preview: true }),
          onChange: (rule) => updateStageFamily('quota', rule),
          onResize: () => slotMenu.refreshLayout?.(),
        });
        disposers.push(() => stageEd.destroy());
        beforeContent.push(stageEd.el);
        onRemove = () => patchModuleConfig('quotas', { showPct: false });
      } else if (subPartKey === 'windowRow' || subPartKey === 'poolTitle') {
        const winId = String(extra.windowId || '');
        const poolKey = String(extra.poolKey || '');
        title = extra.label || winId || poolKey;
        beforeContent.push(
          h('div', { className: 'canvas-menu-section is-last' }, [
            buildSegRow(
              t('settings.str.quotaRowStyle'),
              cfg.rowStyle || 'bar',
              [
                { value: 'bar', label: t('settings.str.quotaStyleBar') },
                { value: 'ring', label: t('settings.str.quotaStyleRing') },
              ],
              (val) => patchModuleConfig('quotas', { rowStyle: val }),
              disposers
            ),
            ...(winId && poolKey && winId !== poolKey
              ? [
                  buildCheckToggleRow(
                    t('settings.str.quotaHideWholePool', { name: extra.poolLabel || poolKey }),
                    true,
                    () => {
                      slotMenu.close?.();
                      patchModuleConfig('quotas', (prev) => ({
                        ...prev,
                        hiddenWindows: Array.from(new Set([...(prev.hiddenWindows || []), poolKey])),
                      }));
                    }
                  ),
                ]
              : []),
          ])
        );
        const hideTarget = subPartKey === 'poolTitle' ? poolKey : winId || poolKey;
        if (hideTarget) {
          onRemove = () =>
            patchModuleConfig('quotas', (prev) => ({
              ...prev,
              hiddenWindows: Array.from(new Set([...(prev.hiddenWindows || []), hideTarget])),
            }));
        }
      } else if (subPartKey === 'legendItem' || subPartKey === 'legend') {
        const lgKey = String(extra.legendKey || '');
        title = lgKey
          ? t(QUOTA_LEGEND_LABEL_KEYS[lgKey] || 'settings.str.quotaShowLegend')
          : t('settings.str.quotaShowLegend');
        const controls = [];
        if (lgKey === 'reserved') {
          controls.push(
            buildToggleRow(
              t('settings.str.quotaShowReservedBar'),
              cfg.showReservedBar !== false,
              (on) => patchModuleConfig('quotas', { showReservedBar: on }),
              disposers
            )
          );
        }
        controls.push(
          buildToggleRow(
            t('settings.str.quotaShowLegend'),
            cfg.showLegend !== false,
            (on) => patchModuleConfig('quotas', { showLegend: on }),
            disposers
          )
        );
        beforeContent.push(h('div', { className: 'canvas-menu-section is-last' }, controls));
        onRemove = () => {
          if (lgKey && QUOTA_LEGEND_ITEM_KEYS.includes(lgKey)) {
            patchModuleConfig('quotas', (prev) => ({
              ...prev,
              hiddenLegendItems: Array.from(new Set([...(prev.hiddenLegendItems || []), lgKey])),
            }));
          } else {
            patchModuleConfig('quotas', { showLegend: false });
          }
        };
      }
    } else if (moduleKey === 'live_tasks') {
      const keyMap = {
        title: { field: 'showTitle', label: t('settings.str.liveShowTitle') },
        timer: { field: 'showTimer', label: t('settings.str.liveShowTimer') },
        mainAction: { field: 'showMainAction', label: t('settings.str.liveShowMainAction') },
        taskSteps: { field: 'showTaskSteps', label: t('settings.str.liveShowTaskSteps') },
        subagents: { field: 'showSubagents', label: t('settings.str.liveShowSubagents') },
      };
      const meta = keyMap[subPartKey];
      if (meta) {
        title = meta.label;
        onRemove = () => patchModuleConfig('live_tasks', { [meta.field]: false });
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
      removeLabel,
      canRemove: Boolean(onRemove),
      onRemove,
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
      },
    });
  }

  function restoreSubElement(moduleKey, restoreKey, extra = {}) {
    if (moduleKey === 'context') {
      const boolFields = new Set([
        'showHeader',
        'showTitle',
        'showAgentBadge',
        'showCapacity',
        'showPct',
        'showBar',
        'showAgentPills',
        'showFreeChannel',
      ]);
      if (boolFields.has(restoreKey)) {
        patchModuleConfig('context', { [restoreKey]: true });
      } else if (restoreKey === 'legendMode') {
        patchModuleConfig('context', { legendMode: 'detailed' });
      } else if (restoreKey === 'channel' && extra.channelKey) {
        patchModuleConfig('context', (prev) => ({
          ...prev,
          hiddenChannels: (prev.hiddenChannels || []).filter((k) => k !== extra.channelKey),
        }));
      }
    } else if (moduleKey === 'quotas') {
      const boolFields = new Set([
        'showHeader',
        'showTitle',
        'showRateHelp',
        'showTierBadge',
        'showUsage',
        'showResetTime',
        'showPct',
        'showLegend',
        'showReservedBar',
      ]);
      if (boolFields.has(restoreKey)) {
        patchModuleConfig('quotas', { [restoreKey]: true });
      } else if (restoreKey === 'legendItem' && extra.legendKey) {
        patchModuleConfig('quotas', (prev) => ({
          ...prev,
          hiddenLegendItems: (prev.hiddenLegendItems || []).filter((k) => k !== extra.legendKey),
        }));
      } else if (restoreKey === 'window' && extra.windowId) {
        patchModuleConfig('quotas', (prev) => ({
          ...prev,
          hiddenWindows: (prev.hiddenWindows || []).filter((k) => k !== extra.windowId),
        }));
      }
    } else if (moduleKey === 'live_tasks') {
      const boolFields = new Set([
        'showTitle',
        'showTimer',
        'showMainAction',
        'showTaskSteps',
        'showSubagents',
      ]);
      if (boolFields.has(restoreKey)) {
        patchModuleConfig('live_tasks', { [restoreKey]: true });
      }
    }
  }

  return {
    openModuleMenu,
    openSubElementMenu,
    restoreSubElement,
  };
}
