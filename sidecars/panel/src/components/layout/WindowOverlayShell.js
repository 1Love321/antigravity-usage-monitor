/**
 * @fileoverview 主窗口双栖挂载外壳 (WindowOverlayShell.js).
 *
 * 采用「分离式双 Shadow Host」架构，彻底规避宿主顶栏层叠上下文 (`z-0` / `overflow: hidden`) 裁切与路由重绘卸载问题：
 * 1. `#ag-usage-monitor-capsule`：轻量顶栏胶囊，优先内嵌停靠至 `[class*="@container/titlebar"]` 右侧按钮组，
 *    支持四级迟滞宽度自适应折叠（`wide` -> `compact` -> `minimal` -> `ring-only`），找不到顶栏时自动回退至右上角固定定位；
 * 2. `#ag-usage-monitor-portal`：常驻 `document.body` 顶层的无遮挡浮层宿主，承载悬停速览卡与完整四标签 `App()` 监控面板，
 *    在宿主切换会话重建顶栏 DOM 时始终保持组件实例、滚动位置与动画状态不丢失。
 */

import { LOCAL_ENDPOINT_ID, WINDOW_BRIDGE_ENDPOINT_KEY, WINDOW_OVERLAY_KEY, WINDOW_OVERLAY_METHODS, isForceTopbarOverlay, isVsCodeExtensionHost, resolveClientEffectiveOverlayMountMode } from '../../../shared/window-bridge-protocol.mjs';
import { createOverlayZoneManager } from './overlay/overlayZoneManager.js';
import { createOverlayPlacement } from './overlay/overlayPlacement.js';
import { createOverlayPanels } from './overlay/overlayPanels.js';
import { createOverlayTheme } from './overlay/overlayTheme.js';
import { createOverlaySessionSync } from './overlay/overlaySessionSync.js';
import { createDisposableScope } from '../../core/disposableScope.js';

import { h, isEventInside, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { copyPlainTextToClipboard } from '../../core/browserIO.js';
import { setTokenUnitMode } from '../../core/formatters.js';
import { deliverCdpBridgeResponses, getWindowBridgeConfig } from '../../core/httpClient.js';
import { i18nStore, setI18nLanguage, t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import {
  buildCapsuleSlotContext,
  createCapsuleSlotNode,
  patchCapsuleOdometerText,
  resolveMultiSessionCapsuleState,
  syncCapsuleSlotNodes,
} from '../widgets/CapsuleBarWidget.js';

import {
  isTopbarMultiSessionVisible as isClientTopbarMultiSessionVisible,
  normalizeCapsuleClickAction,
  normalizeCapsuleHoverMode,
  normalizeConsumptionModules,
  normalizeHoverModules as normalizeClientHoverModules,
  normalizeMultiSessionCapsuleStyle,
  normalizeTopbarMultiSessionMode as normalizeClientTopbarMultiSessionMode,
  normalizeTopbarCapsuleSlots as normalizeClientTopbarSlots,
  normalizePluginUpdateMode as normalizeClientUpdateMode,
  normalizePromptCacheOverlayAlert,
  normalizePromptCacheOverlayGlow,
} from '../../../shared/settings-normalization.mjs';
import {
  applyHostSelectedModelToQuotas,
  evaluatePromptCacheAutoCompactStatus,
  evaluatePromptCacheStatus,
  formatPromptCacheContextSummary,
  formatPromptCacheCountdown,
} from '../../../shared/telemetry-display-rules.mjs';

import { fetchTelemetry, selectConversation, setOverlayStepsDemand, startAsyncTelemetryLoop } from '../../store/telemetryActions.js';
import { skipPromptCacheAutoCompactCycle } from '../../store/settingsActions.js';
import { getDefaultCtxInspectorAgentId, resolveOverlayCtxInspectorAgentId, resolveScopedConversation } from '../../domain/telemetrySelectors.js';
import { telemetryStore } from '../../store/telemetryState.js';
import { triggerPluginUpdate } from '../../store/maintenanceActions.js';
import { navigateToPluginUpdateFailure, uiStore } from '../../store/uiStore.js';

import {
  CAPSULE_HOST_ID,
  PORTAL_HOST_ID,
  attachShadowStyles,
  computeCapsuleLayoutMode,
  computeCapsuleLayoutState,
  readHostComposerSelectedModel,
  resolveHostChatAlertGeometry,
} from './overlayHostAnchors.js';

export { computeCapsuleLayoutMode, computeCapsuleLayoutState };

export function mountWindowOverlay() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;

  // 先读取旧实例缓存的遥测快照与展开态（热升级时无缝承接数据与悬停状态，杜绝闪烁或关开），再安全卸载旧实例
  let carryOverTelemetry = null;
  let carryOverTooltipOpen = false;
  let carryOverPopoverOpen = false;
  let carryOverMultiHoverOpen = false;
  let carryOverMultiPinnedOpen = false;
  let carryOverPointer = null;
  const prevOv = window[WINDOW_OVERLAY_KEY];
  if (prevOv) {
    try {
      carryOverTelemetry = prevOv.getTelemetrySnapshot?.() || null;
      carryOverTooltipOpen = Boolean(prevOv.isHoverOpen?.());
      carryOverPopoverOpen = Boolean(prevOv.isOpen?.());
      carryOverMultiHoverOpen = Boolean(prevOv.isMultiHoverOpen?.());
      carryOverMultiPinnedOpen = Boolean(prevOv.isMultiPinnedOpen?.());
      carryOverPointer = prevOv.getLastPointer?.() || null;
      prevOv[WINDOW_OVERLAY_METHODS.dispose]?.();
    } catch (error) {
      console.error('Previous window overlay disposal failed', error);
    }
  }
  document.getElementById(CAPSULE_HOST_ID)?.remove?.();
  document.getElementById(PORTAL_HOST_ID)?.remove?.();
  const staleSatellites = document.querySelectorAll?.('.wm-zone-satellite') || [];
  for (const staleSat of staleSatellites) {
    staleSat?.remove?.();
  }

  const bridgeConfig = getWindowBridgeConfig();
  const bundleVersion = String(bridgeConfig?.bundleVersion || '');
  const stylesCss = String(bridgeConfig?.stylesCss || '');
  const activeBridgeEndpointId = String(
    bridgeConfig?.[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID
  );
  const reusableCarryOver =
    carryOverTelemetry &&
    String(carryOverTelemetry?.endpoint?.id || LOCAL_ENDPOINT_ID) === activeBridgeEndpointId
      ? carryOverTelemetry
      : null;
  const seedTelemetry =
    (bridgeConfig?.initialTelemetry && typeof bridgeConfig.initialTelemetry === 'object'
      ? bridgeConfig.initialTelemetry
      : null) || reusableCarryOver;
  if (bridgeConfig?.initialTelemetry) {
    delete bridgeConfig.initialTelemetry;
  }
  if (seedTelemetry) {
    setI18nLanguage(seedTelemetry?.settings?.language);
    setTokenUnitMode(seedTelemetry?.settings?.tokenUnitMode);
    telemetryStore.setState({
      telemetry: seedTelemetry,
      minuteTick: Math.floor(Date.now() / 30000),
      syncState: 'idle',
    });
  } else {
    const initialSettings = telemetryStore.getState().telemetry?.settings;
    setI18nLanguage(initialSettings?.language);
    setTokenUnitMode(initialSettings?.tokenUnitMode);
  }

  let disposed = false;
  setOverlayStepsDemand(carryOverPopoverOpen);
  const scope = createDisposableScope('WindowOverlay');
  scope.add(() => setOverlayStepsDemand(false));
  try {
    function inspectSessionInMonitor(cascadeId) {
      if (!cascadeId || cascadeId === 'current') return;
      uiStore.setState({
        activeView: 'overview',
        selectedAgentScope: 'all',
        ctxInspectorAgentId: getDefaultCtxInspectorAgentId(
          telemetryStore.getState().telemetry?.settings
        ),
      });
      void selectConversation(cascadeId);
      setMultiOpen(false);
      setPopoverOpen(true);
    }

    // --- 1. 创建顶栏/输入框双胶囊 Shadow Host（左：多会话实时信息；右：单会话指标胶囊） ---
    const capsuleHost = document.createElement('div');
    capsuleHost.id = CAPSULE_HOST_ID;
    scope.add(() => capsuleHost.remove());
    capsuleHost.className = 'wm-capsule-host';
    capsuleHost.setAttribute('data-dock', 'fixed');
    capsuleHost.setAttribute('data-layout', 'wide');
    // 隔离冒泡事件，防止嵌入输入框工具栏时点击或回车误触外层编辑框聚焦或表单提交
    capsuleHost.addEventListener?.('mousedown', (e) => e.stopPropagation?.());
    capsuleHost.addEventListener?.('click', (e) => e.stopPropagation?.());
    capsuleHost.addEventListener?.('keydown', (e) => {
      if (e?.key !== 'Escape') {
        e.stopPropagation?.();
      }
    });
    const capsuleShadow = capsuleHost.attachShadow({ mode: 'open' });
    attachShadowStyles(capsuleShadow, stylesCss, { slimCapsule: true });

    // 左侧无边框多会话实时触发按钮（固定预占宽度，不随运行数跳动）
    const multiDot = h('span', { className: 'wm-multi-dot' });
    const multiLabel = h('span', { className: 'wm-multi-label', text: t('capsule.multiZero') });
    const multiBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-multi-btn',
        'aria-label': t('capsule.ariaMulti'),
        'aria-expanded': 'false',
        onClick: (e) => {
          e.stopPropagation();
          if (panels.multiOpen && panels.multiPinned) {
            setMultiOpen(false);
          } else {
            setMultiOpen(true, { pinned: true });
          }
        },
        onContextmenu: (e) => {
          e.preventDefault();
          e.stopPropagation();
          void fetchTelemetry({ force: true });
        },
        onMouseenter: (e) => {
          recordPointerCoords(e);
          panels.cancelMultiClose();
          if (!panels.popoverOpen && !panels.multiPinned) {
            setMultiOpen(true, { pinned: false });
          }
        },
        onMouseleave: (e) => {
          recordPointerCoords(e);
          if (!panels.multiPinned) {
            scheduleMultiHoverClose();
          }
        },
      },
      [multiDot, multiLabel]
    );

    // 构建可复用的预占胶囊槽位节点（由 CapsuleBarWidget 共享创建，支持 1..5 项动态槽位）
    const capsuleSlots = [
      createCapsuleSlotNode(0, 'tps'),
      createCapsuleSlotNode(1, 'ttft'),
      createCapsuleSlotNode(2, 'context'),
      createCapsuleSlotNode(3, 'none'),
      createCapsuleSlotNode(4, 'none'),
    ];
    const capsuleSeps = [
      h('span', { className: 'wm-sep wm-sep-speed', 'data-sep-for-rank': '2' }),
      h('span', { className: 'wm-sep wm-sep-quota', 'data-sep-for-rank': '3' }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
    ];
    let lastSlotCount = 3;
    let lastShowMulti = true;
    let lastCapsuleLayoutSig = '';
    let lastRunningCount = 0;
    let lastShowUpdate = false;
    let isTopbarUpdating = false;

    function resolveEffectiveShowMulti(telemetry, runningCountOverride = null) {
      const mode = normalizeClientTopbarMultiSessionMode(
        telemetry?.settings?.topbarMultiSessionMode,
        telemetry?.settings?.showTopbarMultiSession
      );
      const count = runningCountOverride !== null ? runningCountOverride : lastRunningCount;
      return isClientTopbarMultiSessionVisible(mode, count);
    }

    const updateDot = h('span', { className: 'wm-update-dot', hidden: true });
    const topbarUpdateIcon = createSvgIcon('arrow-down', { size: 10 });
    const topbarUpdateLabel = h('span', {
      className: 'wm-update-label',
      text: t('capsule.newVersion'),
    });
    const topbarUpdateBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-update-btn',
        hidden: true,
        'aria-label': t('capsule.ariaUpdateTitle'),
        title: t('capsule.ariaUpdateTitle'),
        onClick: async (e) => {
          e.stopPropagation();
          if (isTopbarUpdating) return;
          isTopbarUpdating = true;
          patchClasses(topbarUpdateBtn, { 'is-updating': true });
          patchSvgIcon(topbarUpdateIcon, 'refresh');
          patchText(topbarUpdateLabel, t('capsule.updating'));
          patchAttr(topbarUpdateBtn, 'disabled', true);
          try {
            const res = await triggerPluginUpdate();
            if (disposed) return;
            if (!res?.ok) {
              navigateToPluginUpdateFailure(res?.message || t('settings.gen.updateSkippedMsg'), {
                tone: res?.skipped ? 'warn' : 'error',
              });
              setPopoverOpen(true);
            }
          } catch (error) {
            console.error('Overlay plugin update failed', error);
            if (!disposed) {
              navigateToPluginUpdateFailure(error?.message || t('settings.gen.updateFailedMsg'), {
                tone: 'error',
              });
              setPopoverOpen(true);
            }
          } finally {
            isTopbarUpdating = false;
            if (!disposed) {
              patchClasses(topbarUpdateBtn, { 'is-updating': false });
              patchSvgIcon(topbarUpdateIcon, 'arrow-down');
              patchAttr(topbarUpdateBtn, 'disabled', false);
              const cs = telemetryStore.getState().telemetry?.cloudStatus;
              patchText(
                topbarUpdateLabel,
                cs?.latestPluginVersion ? `v${cs.latestPluginVersion}` : t('capsule.newVersion')
              );
            }
          }
        },
        onMouseenter: (e) => {
          recordPointerCoords(e);
          panels.cancelHoverClose();
          if (!panels.popoverOpen && !panels.multiPinned) {
            if (panels.multiOpen) {
              setMultiOpen(false);
            }
            setTooltipOpen(true);
          }
        },
        onMouseleave: (e) => {
          recordPointerCoords(e);
          panels.scheduleHoverClose();
        },
      },
      [topbarUpdateIcon, topbarUpdateLabel]
    );

    function resolveSoleSlotElForButton(sourceBtn) {
      const ownerEntry = zoneManager?.getEntryForButton?.(sourceBtn);
      if (ownerEntry?.slotIndices?.length !== 1) return null;
      return capsuleSlots[ownerEntry.slotIndices[0]]?.el || null;
    }

    function findClickedCapsuleSlotKey(e, sourceBtn = null) {
      const path = typeof e?.composedPath === 'function' ? e.composedPath() : [];
      for (const node of path) {
        if (node?.classList?.contains?.('wm-cap-slot')) {
          const metric = node.getAttribute?.('data-metric');
          if (metric && metric !== 'none') return metric;
        }
      }
      const closest = e?.target?.closest?.('.wm-cap-slot[data-metric]');
      const fallback = closest?.getAttribute?.('data-metric') || '';
      if (fallback && fallback !== 'none') return fallback;
      const soleSlotEl = resolveSoleSlotElForButton(sourceBtn);
      const soleMetric = soleSlotEl?.getAttribute?.('data-metric') || '';
      return soleMetric && soleMetric !== 'none' ? soleMetric : '';
    }

    function resolveTargetViewForCapsuleSlot(slotKey) {
      if (!slotKey) return '';
      if (slotKey === 'cost' || slotKey === 'session_cost') {
        const consMods = normalizeConsumptionModules(
          telemetryStore.getState().telemetry?.settings?.consumptionModules
        );
        if (consMods.length > 0) return 'consumption';
        return slotKey === 'session_cost' ? 'steps' : 'overview';
      }
      if (
        slotKey === 'tps' ||
        slotKey === 'stream_tps' ||
        slotKey === 'avg_tps' ||
        slotKey === 'ttft' ||
        slotKey === 'cache_hit' ||
        slotKey === 'session_tokens'
      ) {
        return 'steps';
      }
      return 'overview';
    }

    function handleCapsuleButtonClick(e, sourceBtn = capsuleBtn) {
      e.stopPropagation();
      zoneManager?.setActiveTriggerButton(sourceBtn);
      const clickAction = normalizeCapsuleClickAction(
        telemetryStore.getState().telemetry?.settings?.capsuleClickAction
      );
      if (clickAction === 'none') return;
      if (clickAction === 'slot_target') {
        const slotKey = findClickedCapsuleSlotKey(e, sourceBtn);
        const targetView = resolveTargetViewForCapsuleSlot(slotKey);
        if (targetView) {
          if (panels.popoverOpen && uiStore.getState().activeView === targetView) {
            setPopoverOpen(false);
          } else {
            uiStore.setState({ activeView: targetView });
            setPopoverOpen(true);
          }
          return;
        }
      }
      setPopoverOpen(!panels.popoverOpen);
    }

    function handleCapsuleButtonContextmenu(e) {
      e.preventDefault();
      e.stopPropagation();
      void fetchTelemetry({ force: true });
    }

    function handleCapsuleButtonMouseenter(e, sourceBtn = capsuleBtn) {
      recordPointerCoords(e);
      zoneManager?.setActiveTriggerButton(sourceBtn);
      const hoverMode = normalizeCapsuleHoverMode(
        telemetryStore.getState().telemetry?.settings?.capsuleHoverMode
      );
      const hoveredSlotEl =
        e?.target?.closest?.('.wm-cap-slot[data-metric]') ||
        resolveSoleSlotElForButton(sourceBtn) ||
        null;
      const hoveredKey = hoveredSlotEl?.getAttribute?.('data-metric') || '';
      if (hoveredKey && hoveredKey !== 'none') {
        panels.setHoveredSlot(hoveredKey, hoveredSlotEl);
      } else if (hoverMode === 'slot') {
        panels.cancelHoverClose();
        return;
      } else {
        const firstVisibleSlot = capsuleSlots.find(
          (s) =>
            !s.el.hasAttribute('hidden') &&
            s.el.getAttribute('data-metric') &&
            s.el.getAttribute('data-metric') !== 'none' &&
            (!sourceBtn || sourceBtn.contains?.(s.el) || s.el.parentNode === sourceBtn)
        ) || capsuleSlots.find(
          (s) =>
            !s.el.hasAttribute('hidden') &&
            s.el.getAttribute('data-metric') &&
            s.el.getAttribute('data-metric') !== 'none'
        );
        if (firstVisibleSlot) {
          panels.setHoveredSlot(firstVisibleSlot.el.getAttribute('data-metric'), firstVisibleSlot.el);
        }
      }
      panels.cancelHoverClose();
      if (!panels.popoverOpen && !panels.multiPinned) {
        if (panels.multiOpen) {
          setMultiOpen(false);
        }
        setTooltipOpen(true);
      }
    }

    function handleCapsuleButtonMouseleave(e) {
      recordPointerCoords(e);
      panels.scheduleHoverClose();
    }

    const capsuleBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-capsule-btn',
        'aria-label': t('capsule.ariaMonitor'),
        'aria-expanded': 'false',
        onClick: (e) => handleCapsuleButtonClick(e, capsuleBtn),
        onContextmenu: handleCapsuleButtonContextmenu,
        onMouseenter: (e) => handleCapsuleButtonMouseenter(e, capsuleBtn),
        onMouseleave: handleCapsuleButtonMouseleave,
      },
      [
        capsuleSlots[0].el,
        capsuleSeps[0],
        capsuleSlots[1].el,
        capsuleSeps[1],
        capsuleSlots[2].el,
        capsuleSeps[2],
        capsuleSlots[3].el,
        capsuleSeps[3],
        capsuleSlots[4].el,
        updateDot,
      ]
    );
    for (let i = 0; i < capsuleSlots.length; i += 1) {
      const slotNode = capsuleSlots[i];
      const onSlotEnter = (e) => {
        recordPointerCoords(e);
        const ownerEntry = zoneManager?.getEntryForSlotEl?.(slotNode.el);
        if (ownerEntry?.capsuleBtn) {
          zoneManager.setActiveTriggerButton(ownerEntry.capsuleBtn);
        }
        const metricKey = slotNode.el.getAttribute('data-metric') || '';
        if (metricKey && metricKey !== 'none') {
          panels.setHoveredSlot(metricKey, slotNode.el);
        }
        panels.cancelHoverClose();
        if (!panels.popoverOpen && !panels.multiPinned) {
          if (panels.multiOpen) {
            setMultiOpen(false);
          }
          setTooltipOpen(true);
        }
      };
      slotNode.el.addEventListener?.('mouseenter', onSlotEnter);
      scope.add(() => slotNode.el.removeEventListener?.('mouseenter', onSlotEnter));
    }
    capsuleShadow.appendChild(multiBtn);
    capsuleShadow.appendChild(capsuleBtn);
    capsuleShadow.appendChild(topbarUpdateBtn);

    let needsDockAfterTopology = false;
    const zoneManager = createOverlayZoneManager({
      capsuleHost,
      capsuleShadow,
      capsuleBtn,
      multiBtn,
      topbarUpdateBtn,
      updateDot,
      capsuleSlots,
      capsuleSeps,
      stylesCss,
      onCapsuleClick: handleCapsuleButtonClick,
      onCapsuleContextmenu: handleCapsuleButtonContextmenu,
      onCapsuleMouseenter: handleCapsuleButtonMouseenter,
      onCapsuleMouseleave: handleCapsuleButtonMouseleave,
      onHostsTopologyChanged: () => {
        needsDockAfterTopology = true;
      },
    });
    scope.add(zoneManager.dispose);

    // --- 2. 创建 Body 顶层浮层 Portal Shadow Host ---
    const portalHost = document.createElement('div');
    portalHost.id = PORTAL_HOST_ID;
    scope.add(() => portalHost.remove());
    portalHost.className = 'wm-portal-host';
    const portalShadow = portalHost.attachShadow({ mode: 'open' });
    attachShadowStyles(portalShadow, stylesCss, { slimCapsule: false });

    const initialSettings = telemetryStore.getState().telemetry?.settings;

    const panels = createOverlayPanels({
      capsuleBtn, multiBtn, topbarUpdateBtn, zoneManager, carryOverPointer,
      isDisposed: () => disposed, positionFloatingElements: () => positionFloatingElements(),
      renderCapsuleTelemetry, inspectSessionInMonitor,
    });
    scope.add(panels.destroy);
    const { popoverEl, hoverTipEl, multiPanelEl } = panels.elements;
    const { setPopoverOpen, setTooltipOpen, setMultiOpen, recordPointerCoords, scheduleMultiHoverClose, isPointerInMultiZone, isPointerStillInCapsule, refreshActiveViewScrollbars, schedulePopoverLayoutSync, renderMultiRunningPanel, renderHoverWidgets } = panels;

    // --- 2.5 主会话 Prompt Cache 临期悬浮提醒（仅空闲主会话、每周期最多提醒一次，含一键复制 /compact） ---
    const cacheAlertTitleEl = h('div', { className: 'wm-cache-alert-title', text: '' });
    const cacheAlertMetaEl = h('div', { className: 'wm-cache-alert-meta text-mono', text: '' });
    const cacheAlertCopyTextEl = h('span', { text: t('promptCache.copyCompactBtn') });
    const cacheAlertSkipTextEl = h('span', { text: t('promptCache.skipAutoCompactBtn') });
    let activeCacheAlertCycleKey = '';
    let activeCacheAlertCascadeId = '';
    let skippingAutoCompactCycle = false;
    let cacheAlertCopyTimer = null;
    let cacheTickTimer = null;
    const dismissedCacheAlertCycles = new Set();

    function rememberDismissedCacheCycle(cycleKey) {
      if (!cycleKey) return;
      if (dismissedCacheAlertCycles.has(cycleKey)) dismissedCacheAlertCycles.delete(cycleKey);
      dismissedCacheAlertCycles.add(cycleKey);
      while (dismissedCacheAlertCycles.size > 32) {
        const oldest = dismissedCacheAlertCycles.values().next().value;
        if (!oldest) break;
        dismissedCacheAlertCycles.delete(oldest);
      }
    }

    function stopCacheTickTimer() {
      if (cacheTickTimer) {
        clearInterval(cacheTickTimer);
        cacheTickTimer = null;
      }
    }

    function hideCacheAlertToast({ markDismissed = false } = {}) {
      if (markDismissed && activeCacheAlertCycleKey) {
        rememberDismissedCacheCycle(activeCacheAlertCycleKey);
      }
      activeCacheAlertCycleKey = '';
      activeCacheAlertCascadeId = '';
      skippingAutoCompactCycle = false;
      if (cacheAlertCopyTimer) {
        clearTimeout(cacheAlertCopyTimer);
        cacheAlertCopyTimer = null;
      }
      patchText(cacheAlertCopyTextEl, t('promptCache.copyCompactBtn'));
      patchText(cacheAlertSkipTextEl, t('promptCache.skipAutoCompactBtn'));
      patchAttr(cacheAlertSkipBtn, 'hidden', true);
      patchAttr(cacheAlertSkipBtn, 'disabled', false);
      patchAttr(cacheAlertGlowEl, 'hidden', true);
      patchAttr(cacheAlertToastEl, 'hidden', true);
    }

    const cacheAlertSkipBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-cache-alert-skip-btn',
        hidden: true,
        onClick: async (e) => {
          e?.stopPropagation?.();
          if (skippingAutoCompactCycle || !activeCacheAlertCycleKey) return;
          skippingAutoCompactCycle = true;
          patchAttr(cacheAlertSkipBtn, 'disabled', true);
          try {
            await skipPromptCacheAutoCompactCycle(
              activeCacheAlertCycleKey,
              activeCacheAlertCascadeId
            );
            if (!disposed) {
              patchText(cacheAlertSkipTextEl, t('promptCache.skippedAutoCompactBtn'));
            }
          } catch (error) {
            console.error('Skip prompt cache auto-compact failed', error);
            if (!disposed) {
              patchAttr(cacheAlertSkipBtn, 'disabled', false);
            }
          } finally {
            if (!disposed) {
              skippingAutoCompactCycle = false;
              renderCapsuleTelemetry();
            }
          }
        },
      },
      [cacheAlertSkipTextEl]
    );

    const cacheAlertCopyBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-cache-alert-copy-btn',
        onClick: async (e) => {
          e?.stopPropagation?.();
          const ok = await copyPlainTextToClipboard('/compact');
          if (disposed) return;
          if (ok) {
            patchText(cacheAlertCopyTextEl, t('promptCache.copiedCompactBtn'));
            if (cacheAlertCopyTimer) clearTimeout(cacheAlertCopyTimer);
            cacheAlertCopyTimer = setTimeout(() => {
              cacheAlertCopyTimer = null;
              if (!disposed) patchText(cacheAlertCopyTextEl, t('promptCache.copyCompactBtn'));
            }, 1800);
          }
        },
      },
      [createSvgIcon('copy', { size: 11 }), cacheAlertCopyTextEl]
    );
    const cacheAlertCloseBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-cache-alert-close-btn',
        'aria-label': t('promptCache.dismissAlert'),
        title: t('promptCache.dismissAlert'),
        onClick: (e) => {
          e?.stopPropagation?.();
          hideCacheAlertToast({ markDismissed: true });
        },
      },
      [createSvgIcon('close', { size: 11 })]
    );
    const cacheAlertGlowEl = h('div', {
      className: 'wm-cache-alert-glow',
      'aria-hidden': 'true',
      hidden: true,
    });
    const cacheAlertToastEl = h(
      'div',
      {
        className: 'wm-cache-alert-toast',
        role: 'status',
        'aria-live': 'polite',
        hidden: true,
      },
      [
        createSvgIcon('warning', { size: 14, className: 'wm-cache-alert-icon' }),
        h('div', { className: 'wm-cache-alert-body' }, [cacheAlertTitleEl, cacheAlertMetaEl]),
        h('div', { className: 'wm-cache-alert-actions' }, [
          cacheAlertSkipBtn,
          cacheAlertCopyBtn,
          cacheAlertCloseBtn,
        ]),
      ]
    );
    scope.add(() => {
      stopCacheTickTimer();
      if (cacheAlertCopyTimer) {
        clearTimeout(cacheAlertCopyTimer);
        cacheAlertCopyTimer = null;
      }
    });

    function positionCacheAlertElements() {
      const glowHidden = cacheAlertGlowEl.hasAttribute('hidden');
      const toastHidden = cacheAlertToastEl.hasAttribute('hidden');
      if (disposed || (glowHidden && toastHidden)) return;
      const vh = Number(typeof window !== 'undefined' ? window.innerHeight || 800 : 800);
      const { paneRect, composerRect } = resolveHostChatAlertGeometry(capsuleHost, portalHost);

      if (!glowHidden && cacheAlertGlowEl.style) {
        cacheAlertGlowEl.style.left = `${paneRect.left}px`;
        cacheAlertGlowEl.style.top = `${paneRect.top}px`;
        cacheAlertGlowEl.style.width = `${paneRect.width}px`;
        cacheAlertGlowEl.style.height = `${paneRect.height}px`;
      }

      if (!toastHidden && cacheAlertToastEl.style) {
        const availW = Math.max(240, paneRect.width - 24);
        const maxBarW = composerRect
          ? Math.max(260, Math.min(composerRect.width, availW, 520))
          : Math.min(availW, 460);
        const rawCenterX = composerRect
          ? composerRect.left + composerRect.width / 2
          : paneRect.left + paneRect.width / 2;
        const halfMin = Math.min(maxBarW / 2, availW / 2);
        const clampedCenterX = Math.max(
          paneRect.left + 12 + halfMin,
          Math.min(paneRect.right - 12 - halfMin, rawCenterX)
        );
        const bottomPx = composerRect
          ? Math.max(18, Math.min(vh - paneRect.top - 72, Math.round(vh - composerRect.top + 10)))
          : 24;
        cacheAlertToastEl.style.left = `${Math.round(clampedCenterX)}px`;
        cacheAlertToastEl.style.bottom = `${bottomPx}px`;
        cacheAlertToastEl.style.maxWidth = `${Math.round(maxBarW)}px`;
      }
    }

    function syncOverlayPromptCacheAlert(telemetry) {
      const promptCache = telemetry?.activeConversation?.promptCache || null;
      const settings = telemetry?.settings || null;
      const ev = evaluatePromptCacheStatus(promptCache, settings);
      const acEval = evaluatePromptCacheAutoCompactStatus(promptCache, settings);
      const acState = promptCache?.autoCompact || null;
      const overlayAlertEnabled = normalizePromptCacheOverlayAlert(settings?.promptCacheOverlayAlert);
      const overlayGlowEnabled = normalizePromptCacheOverlayGlow(
        settings?.promptCacheOverlayGlow,
        overlayAlertEnabled
      );

      const needLiveTick =
        !document.hidden && ev.enabled && (ev.state === 'warm' || ev.state === 'expiring');
      if (needLiveTick && !cacheTickTimer) {
        cacheTickTimer = setInterval(() => {
          if (disposed || document.hidden) {
            stopCacheTickTimer();
            return;
          }
          renderCapsuleTelemetry();
        }, 1000);
      } else if (!needLiveTick) {
        stopCacheTickTimer();
      }

      if (!ev.enabled || (!overlayAlertEnabled && !overlayGlowEnabled) || !ev.cycleKey) {
        hideCacheAlertToast();
        return;
      }

      const canKeepVisibleExpired =
        overlayAlertEnabled &&
        ev.state === 'expired' &&
        activeCacheAlertCycleKey === ev.cycleKey &&
        !dismissedCacheAlertCycles.has(ev.cycleKey);
      const shouldShowExpiring =
        ev.shouldAlert && !dismissedCacheAlertCycles.has(ev.cycleKey);

      if (!shouldShowExpiring && !canKeepVisibleExpired) {
        hideCacheAlertToast();
        return;
      }

      activeCacheAlertCycleKey = ev.cycleKey;
      activeCacheAlertCascadeId = ev.cascadeId;
      if (overlayAlertEnabled) {
        const canSkipAutoCompact = Boolean(
          acEval.active &&
            acState?.supportedEndpoint !== false &&
            !acState?.skipped &&
            acState?.state !== 'triggered' &&
            acState?.state !== 'unsupported' &&
            (acEval.state === 'scheduled' || acEval.state === 'due')
        );
        const titleText =
          ev.state === 'expired'
            ? t('promptCache.alertExpiredTitle')
            : t('promptCache.alertExpiringTitle', {
                time: formatPromptCacheCountdown(ev.remainingSec),
              });
        let metaText = t('promptCache.alertMeta', {
          model: ev.modelLabel || ev.modelFamily || t('fmt.unknownModel'),
          ctx: formatPromptCacheContextSummary(ev.contextPct, ev.contextTokens),
        });
        if (canSkipAutoCompact && acEval.remainingToTriggerSec > 0) {
          metaText += ` · ${t('promptCache.autoCompactCountdown', {
            time: formatPromptCacheCountdown(acEval.remainingToTriggerSec),
          })}`;
        } else if (acState?.state === 'triggered' && acState?.cycleKey === ev.cycleKey) {
          metaText += ` · ${t('promptCache.autoCompactTriggeredShort')}`;
        } else if (acState?.skipped && acState?.cycleKey === ev.cycleKey) {
          metaText += ` · ${t('promptCache.skippedAutoCompactBtn')}`;
        }
        patchText(cacheAlertTitleEl, titleText);
        patchText(cacheAlertMetaEl, metaText);
        patchAttr(cacheAlertSkipBtn, 'hidden', !canSkipAutoCompact);
        patchAttr(cacheAlertSkipBtn, 'disabled', skippingAutoCompactCycle);
        patchText(cacheAlertSkipTextEl, t('promptCache.skipAutoCompactBtn'));
        patchClasses(cacheAlertToastEl, {
          'is-expired': ev.state === 'expired',
        });
      }
      patchClasses(cacheAlertGlowEl, {
        'is-expired': ev.state === 'expired',
      });
      patchAttr(cacheAlertGlowEl, 'hidden', !overlayGlowEnabled);
      patchAttr(cacheAlertToastEl, 'hidden', !overlayAlertEnabled);
      positionCacheAlertElements();
    }

    const theme = createOverlayTheme({
      capsuleHost,
      portalHost,
      getCapsuleHosts: zoneManager.getAllHosts,
      panelElements: [popoverEl, hoverTipEl, multiPanelEl, cacheAlertGlowEl, cacheAlertToastEl],
      isDisposed: () => disposed,
      getSettings: () => telemetryStore.getState().telemetry?.settings,
    });
    scope.add(theme.dispose);
    const { syncPortalAppearance, ensureWorkbenchThemeObserved } = theme;

    portalShadow.appendChild(cacheAlertGlowEl);
    portalShadow.appendChild(multiPanelEl);
    portalShadow.appendChild(hoverTipEl);
    portalShadow.appendChild(popoverEl);
    portalShadow.appendChild(cacheAlertToastEl);
    syncPortalAppearance(initialSettings);
    (document.body || document.documentElement).appendChild(portalHost);

    // --- 3. 几何测量、IDE 主题桥接、顶栏停靠与防溢出定位 ---
    let composerAvailableFlag = true;
    const placement = createOverlayPlacement({
      capsuleHost,
      portalHost,
      capsuleBtn,
      multiBtn,
      topbarUpdateBtn,
      zoneManager,
      panels,
      theme,
      isDisposed: () => disposed,
      getTelemetry: () => telemetryStore.getState().telemetry,
      resolveEffectiveShowMulti,
      onComposerAvailabilityChanged: (avail) => {
        composerAvailableFlag = Boolean(avail);
        const curTel = telemetryStore.getState().telemetry;
        const curSettings = curTel?.settings || null;
        const curMountMode = resolveClientEffectiveOverlayMountMode(curSettings);
        const curSlots = normalizeClientTopbarSlots(curSettings?.topbarCapsuleSlots);
        zoneManager.syncLayout(curSettings, {
          mountMode: curMountMode,
          forceZone: isForceTopbarOverlay() ? 'topbar' : null,
          showMulti: resolveEffectiveShowMulti(curTel),
          slotKeys: curSlots,
          isRunning: Boolean(capsuleBtn.classList?.contains?.('is-running')),
          isSlotHoverMode: normalizeCapsuleHoverMode(curSettings?.capsuleHoverMode) === 'slot',
          showUpdatePrompt: lastShowUpdate,
          composerAvailable: composerAvailableFlag,
          popoverOpen: panels.popoverOpen,
        });
      },
    });
    scope.add(placement.dispose);
    const { positionFloatingElements, updateResponsiveLayout, ensureCapsuleDocked, scheduleDockSync, resolveRuntimeDockTarget, isDockPlacementSynced, syncCapsuleOsAttr } = placement;

    function applyCapsuleSlots(slotKeys, slotCtx) {
      syncCapsuleSlotNodes(capsuleSlots, capsuleSeps, slotKeys, slotCtx);
    }

    let cachedComposerModelBtn = null;
    let lastHostSelectedModelText = '';
    let hasDynamicQuotaSlot = false;
    let lastModelFallbackScanAtMs = 0;
    function syncHostSelectedModel({ renderIfChanged = true, allowFallbackScan = false } = {}) {
      if (disposed || !hasDynamicQuotaSlot) return false;
      let shouldFallback = allowFallbackScan;
      if (shouldFallback && !cachedComposerModelBtn?.isConnected) {
        const now = Date.now();
        if (now - lastModelFallbackScanAtMs < 1200) {
          shouldFallback = false;
        } else {
          lastModelFallbackScanAtMs = now;
        }
      }
      const res = readHostComposerSelectedModel(capsuleHost, portalHost, cachedComposerModelBtn, {
        allowFallbackScan: shouldFallback,
      });
      cachedComposerModelBtn = res.btn || null;
      const nextText = String(res.text || '');
      if (nextText === lastHostSelectedModelText) return false;
      lastHostSelectedModelText = nextText;
      if (renderIfChanged) {
        renderCapsuleTelemetry();
      }
      return true;
    }

    // --- 4. 实时遥测状态绑定（双胶囊与多会话/动态组件浮层就地更新，零硬编码、零布局跳动） ---
    function renderCapsuleTelemetry() {
      if (disposed) return;
      const telSt = telemetryStore.getState();
      const uiSt = uiStore.getState();
      const telemetry = telSt.telemetry;

      setI18nLanguage(telemetry?.settings?.language);
      setTokenUnitMode(telemetry?.settings?.tokenUnitMode);
      syncPortalAppearance(telemetry?.settings);
      syncCapsuleOsAttr();

      const slotKeys = normalizeClientTopbarSlots(telemetry?.settings?.topbarCapsuleSlots);
      hasDynamicQuotaSlot = slotKeys.some(
        (key) => key === 'quota_auto' || key === 'quota_current'
      );
      if (!hasDynamicQuotaSlot) {
        cachedComposerModelBtn = null;
        lastHostSelectedModelText = '';
      }

      if (!telemetry) {
        lastRunningCount = 0;
        const showMulti = resolveEffectiveShowMulti(null, 0);
        patchAttr(multiBtn, 'hidden', !showMulti);
        patchAttr(capsuleHost, 'data-multi', showMulti ? 'on' : 'off');
        if (!showMulti && panels.multiOpen) {
          setMultiOpen(false);
        }
        patchClasses(multiBtn, { 'is-running': false, 'is-waiting': false });
        patchCapsuleOdometerText(multiLabel, t('capsule.multiZero'), { resetKey: 'multi' });
        panels.renderLoadingMulti();

        applyCapsuleSlots(slotKeys, { hasTelemetry: false });
        zoneManager.syncLayout(null, {
          mountMode: resolveClientEffectiveOverlayMountMode(null),
          forceZone: isForceTopbarOverlay() ? 'topbar' : null,
          showMulti,
          slotKeys,
          isRunning: false,
          isSlotHoverMode: false,
          showUpdatePrompt: false,
          composerAvailable: composerAvailableFlag,
          popoverOpen: panels.popoverOpen,
        });
        if (needsDockAfterTopology) {
          needsDockAfterTopology = false;
          ensureCapsuleDocked();
        }
        if (showMulti !== lastShowMulti || slotKeys.length !== lastSlotCount) {
          lastShowMulti = showMulti;
          lastSlotCount = slotKeys.length;
          updateResponsiveLayout();
        }
        syncOverlayPromptCacheAlert(null);
        return;
      }

      const overlayCtxAgentId = resolveOverlayCtxInspectorAgentId(
        telemetry,
        uiSt.ctxInspectorAgentId
      );
      const { agents, scopedConv: overviewScopedConv, ctxAgent, aggregated } =
        resolveScopedConversation(telemetry, 'all', overlayCtxAgentId);
      const { scopedConv: capsuleScopedConv } = resolveScopedConversation(
        telemetry,
        uiSt.selectedAgentScope,
        overlayCtxAgentId
      );
      const overviewActive = overviewScopedConv || telemetry.activeConversation || {};
      if (hasDynamicQuotaSlot) {
        syncHostSelectedModel({ renderIfChanged: false, allowFallbackScan: true });
      }
      const slotCtx = buildCapsuleSlotContext(telemetry, {
        scopedConv: capsuleScopedConv,
        overviewConv: overviewActive,
        ctxAgent,
        aggregated,
      });
      if (lastHostSelectedModelText && slotCtx.quotas) {
        const effectiveQuotas = applyHostSelectedModelToQuotas(
          slotCtx.quotas,
          lastHostSelectedModelText
        );
        if (effectiveQuotas !== slotCtx.quotas) {
          slotCtx.quotas = effectiveQuotas;
        }
      }
      const {
        rawRunningList,
        runningCount,
        runningSubCount,
        runningSwarmCount,
        hasWaiting,
        multiBtnText,
      } = resolveMultiSessionCapsuleState(telemetry, {
        agents,
        aggregated,
        latestTokPerSec: overviewActive.latestTokPerSec ?? null,
        contextUsedPct: slotCtx.usedPct,
      });

      lastRunningCount = runningCount;
      const showMulti = resolveEffectiveShowMulti(telemetry, runningCount);
      patchAttr(multiBtn, 'hidden', !showMulti);
      patchAttr(capsuleHost, 'data-multi', showMulti ? 'on' : 'off');
      if (!showMulti && panels.multiOpen) {
        setMultiOpen(false, { immediate: true, skipRecordClosed: true });
      }

      const multiStyle = normalizeMultiSessionCapsuleStyle(
        telemetry.settings?.multiSessionCapsuleStyle
      );
      const slotCfgRaw = telemetry.settings?.capsuleSlotConfigs;
      const itemZonesRaw = telemetry.settings?.capsuleItemZones;
      const curMountMode = resolveClientEffectiveOverlayMountMode(telemetry.settings);
      const hasLiveSlotMetrics = Boolean(
        slotCtx.hasTelemetry &&
          (slotCtx.tps > 0 ||
            slotCtx.ttft > 0 ||
            slotCtx.usedPct > 0 ||
            slotCtx.cacheHitPct != null)
      );
      const capsuleLayoutSig = `${curMountMode}|${showMulti ? 1 : 0}|${slotKeys.join(',')}|${multiStyle}|${hasLiveSlotMetrics ? 1 : 0}|${String(telemetry.settings?.fontScale || '')}|${slotCfgRaw ? JSON.stringify(slotCfgRaw) : ''}|${itemZonesRaw ? JSON.stringify(itemZonesRaw) : ''}`;
      const layoutInputsChanged =
        showMulti !== lastShowMulti ||
        slotKeys.length !== lastSlotCount ||
        capsuleLayoutSig !== lastCapsuleLayoutSig;

      patchClasses(multiBtn, {
        'is-running': runningCount > 0 && !hasWaiting,
        'is-waiting': runningCount > 0 && hasWaiting,
        'is-compact-count': multiStyle === 'compact_count',
        'is-dot-only': multiStyle === 'dot_only',
      });
      if (multiStyle !== 'dot_only') {
        patchCapsuleOdometerText(
          multiLabel,
          multiStyle === 'compact_count' ? String(runningCount) : multiBtnText,
          { resetKey: `multi:${multiStyle}` }
        );
      }

      renderMultiRunningPanel(
        rawRunningList,
        runningCount,
        runningSubCount,
        telSt.hostRouteConversationId,
        runningSwarmCount
      );

      const isSlotHoverMode =
        normalizeCapsuleHoverMode(telemetry.settings?.capsuleHoverMode) === 'slot';
      applyCapsuleSlots(slotKeys, slotCtx);

      const updateMode = normalizeClientUpdateMode(
        telemetry.settings?.pluginUpdateMode,
        telemetry.settings?.autoUpdatePlugin
      );
      const showUpdatePrompt =
        Boolean(telemetry.cloudStatus?.updateAvailable) && updateMode !== 'off';
      const latestVer = telemetry.cloudStatus?.latestPluginVersion || '';
      patchAttr(updateDot, 'hidden', !showUpdatePrompt);
      patchAttr(topbarUpdateBtn, 'hidden', !showUpdatePrompt);

      zoneManager.syncLayout(telemetry.settings, {
        mountMode: curMountMode,
        forceZone: isForceTopbarOverlay() ? 'topbar' : null,
        showMulti,
        slotKeys,
        isRunning: slotCtx.isRunning,
        isSlotHoverMode,
        showUpdatePrompt,
        composerAvailable: composerAvailableFlag,
        popoverOpen: panels.popoverOpen,
      });
      if (needsDockAfterTopology || layoutInputsChanged) {
        lastShowMulti = showMulti;
        lastSlotCount = slotKeys.length;
        lastCapsuleLayoutSig = capsuleLayoutSig;
        if (needsDockAfterTopology) {
          needsDockAfterTopology = false;
          ensureCapsuleDocked();
        } else {
          updateResponsiveLayout();
        }
      }
      syncPortalAppearance(telemetry?.settings);
      syncOverlayPromptCacheAlert(telemetry);
      panels.updateNotice(
        showUpdatePrompt,
        latestVer,
        zoneManager.getActiveTriggerHost().getAttribute('data-dock') === 'composer'
      );
      if (showUpdatePrompt) {
        const updatingNow = isTopbarUpdating || Boolean(telemetry.cloudStatus?.isUpdating);
        patchAttr(topbarUpdateBtn, 'disabled', updatingNow);
        patchClasses(topbarUpdateBtn, { 'is-updating': updatingNow });
        patchSvgIcon(topbarUpdateIcon, updatingNow ? 'refresh' : 'arrow-down');
        if (!isTopbarUpdating) {
          patchText(
            topbarUpdateLabel,
            telemetry.cloudStatus?.isUpdating
              ? t('capsule.updating')
              : latestVer
                ? `v${latestVer}`
                : t('capsule.newVersion')
          );
        }
        patchAttr(topbarUpdateBtn, 'title', t('capsule.ariaUpdateTitle'));
      }
      if (showUpdatePrompt !== lastShowUpdate) {
        lastShowUpdate = showUpdatePrompt;
        updateResponsiveLayout();
      }

      // --- 同步动态悬停组件宿主（0 项且无更新提示时自动关闭悬停窗，点击完整浮窗不受影响） ---
      const hoverModuleKeys = normalizeClientHoverModules(telemetry.settings?.hoverModules);
      panels.syncHoverAvailability(hoverModuleKeys, showUpdatePrompt);
      if (panels.tooltipOpen) {
        renderHoverWidgets();
        positionFloatingElements();
      }
    }

    const sessionSync = createOverlaySessionSync({ isDisposed: () => disposed, ensureCapsuleDocked });
    const { syncHostRouteIfChanged } = sessionSync;

    const unsubStore = telemetryStore.subscribe(
      (st) => ({
        syncState: st.syncState,
        telemetry: st.telemetry,
        minuteTick: st.minuteTick,
        selectedConversationId: st.selectedConversationId,
      }),
      (slice) => {
        const nextMountMode = resolveClientEffectiveOverlayMountMode(slice.telemetry?.settings);
        if (
          !isVsCodeExtensionHost() &&
          !isForceTopbarOverlay() &&
          (slice.telemetry?.settings?.enableWindowOverlay === false || nextMountMode === 'sidebar')
        ) {
          if (panels.popoverOpen) setPopoverOpen(false);
          if (panels.multiOpen) setMultiOpen(false, { immediate: true, skipRecordClosed: true });
          if (panels.tooltipOpen) setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
        } else if (nextMountMode !== sessionSync.getMountMode()) {
          sessionSync.setMountMode(nextMountMode);
          ensureCapsuleDocked();
        }
        sessionSync.setMountMode(nextMountMode);
        renderCapsuleTelemetry();
        if (panels.popoverOpen) {
          schedulePopoverLayoutSync();
        }
      }
    );
    scope.add(unsubStore);

    let prevUiAgentScope = uiStore.getState().selectedAgentScope;
    let prevUiCtxAgentId = uiStore.getState().ctxInspectorAgentId;
    const unsubUiScope = uiStore.subscribe(
      (st) => ({
        selectedAgentScope: st.selectedAgentScope,
        ctxInspectorAgentId: st.ctxInspectorAgentId,
        activeView: st.activeView,
        stepsSubTab: st.stepsSubTab,
        settingsSubTab: st.settingsSubTab,
        settingsStructureTab: st.settingsStructureTab,
      }),
      (nextUiSlice) => {
        const capsuleScopeChanged =
          nextUiSlice.selectedAgentScope !== prevUiAgentScope ||
          nextUiSlice.ctxInspectorAgentId !== prevUiCtxAgentId;
        prevUiAgentScope = nextUiSlice.selectedAgentScope;
        prevUiCtxAgentId = nextUiSlice.ctxInspectorAgentId;
        if (capsuleScopeChanged) {
          renderCapsuleTelemetry();
        }
        if (panels.popoverOpen) {
          schedulePopoverLayoutSync();
          if (
            typeof requestAnimationFrame === 'function' &&
            !popoverEl.classList?.contains?.('is-width-morphing')
          ) {
            panels.queueLayoutSync(true);
          }
        }
      }
    );
    scope.add(unsubUiScope);

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        patchAttr(multiBtn, 'aria-label', t('capsule.ariaMulti'));
        zoneManager.refreshLocale();
        patchAttr(topbarUpdateBtn, 'aria-label', t('capsule.ariaUpdateTitle'));
        patchAttr(topbarUpdateBtn, 'title', t('capsule.ariaUpdateTitle'));
        patchAttr(cacheAlertCloseBtn, 'aria-label', t('promptCache.dismissAlert'));
        patchAttr(cacheAlertCloseBtn, 'title', t('promptCache.dismissAlert'));
        if (!cacheAlertCopyTimer) {
          patchText(cacheAlertCopyTextEl, t('promptCache.copyCompactBtn'));
        }
        patchText(cacheAlertSkipTextEl, t('promptCache.skipAutoCompactBtn'));
        panels.refreshLocale();
        renderCapsuleTelemetry();
      }
    );
    scope.add(unsubI18n);

    // --- 5. 宿主会话路由跟随与全局交互监听 ---
    const onDocMouseDown = (e) => {
      const insideAnyCapsule = zoneManager.isEventInsideAnyHost(e);
      if (panels.popoverOpen && !isEventInside(e, popoverEl) && !insideAnyCapsule) {
        setPopoverOpen(false);
      }
      if (
        panels.multiOpen &&
        !panels.multiPinned &&
        !isEventInside(e, multiPanelEl) &&
        !insideAnyCapsule
      ) {
        setMultiOpen(false);
      }
      if (
        panels.tooltipOpen &&
        !insideAnyCapsule &&
        !(panels.isHoverInteractive() && isEventInside(e, hoverTipEl))
      ) {
        setTooltipOpen(false);
      }
    };

    const onDocKeyDown = (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        if (panels.popoverOpen) {
          setPopoverOpen(false);
        }
        if (panels.multiOpen && (!panels.multiPinned || isEventInside(e, multiPanelEl))) {
          setMultiOpen(false);
        }
        if (panels.tooltipOpen) {
          setTooltipOpen(false);
        }
      }
    };

    const onWindowPointerMove = (e) => {
      recordPointerCoords(e);
      // 悬停态自愈：未收到胶囊 mouseleave（如指针掠入系统菜单栏后返回）时，按实时坐标兜底关闭
      if (panels.tooltipOpen && !panels.isPointerInHoverZone()) {
        setTooltipOpen(false);
      }
      if (panels.multiOpen && !panels.multiPinned && !panels.hasPendingMultiClose() && !isPointerInMultiZone()) {
        scheduleMultiHoverClose();
      }
    };
    const onDocMouseLeave = (e) => {
      if (e?.relatedTarget) return;
      panels.clearPointer();
      if (panels.tooltipOpen) {
        setTooltipOpen(false);
      }
      if (panels.multiOpen && !panels.multiPinned) {
        setMultiOpen(false);
      }
    };
    const onWindowBlur = () => {
      panels.clearPointer();
      if (panels.tooltipOpen) {
        setTooltipOpen(false);
      }
      if (panels.multiOpen && !panels.multiPinned) {
        setMultiOpen(false);
      }
    };
    const onWindowResize = () => {
      updateResponsiveLayout();
      positionCacheAlertElements();
    };
    const onPopState = () => syncHostRouteIfChanged();
    const onDocFocusIn = () => syncHostRouteIfChanged();
    const onVisibilityChange = () => {
      if (document.hidden) {
        uiStore.setState({ monitorVisible: false });
        stopCacheTickTimer();
        panels.pauseMultiTicker();
        panels.clearPointer();
        if (panels.tooltipOpen) {
          setTooltipOpen(false);
        }
        if (panels.multiOpen && !panels.multiPinned) {
          setMultiOpen(false);
        }
        return;
      }
      if (!document.hidden && !disposed) {
        uiStore.setState({ monitorVisible: panels.popoverOpen });
        renderCapsuleTelemetry();
        syncHostRouteIfChanged();
      }
    };

    let hostDomObserver = null;
    let hostDomRafId = 0;
    scope.add(() => {
      cachedComposerModelBtn = null;
      if (!hostDomRafId) return;
      const cancelRaf =
        typeof window.cancelAnimationFrame === 'function'
          ? window.cancelAnimationFrame.bind(window)
          : typeof cancelAnimationFrame === 'function'
            ? cancelAnimationFrame
            : null;
      if (cancelRaf) cancelRaf(hostDomRafId);
      hostDomRafId = 0;
    });
    let hostDomMicrotaskPending = false;
    function flushHostDomMutationCheck() {
      if (disposed) return;
      syncHostRouteIfChanged();
      syncHostSelectedModel({ renderIfChanged: true, allowFallbackScan: false });
      if (!theme.hasObservedWorkbench()) {
        ensureWorkbenchThemeObserved();
      }
      const dock = resolveRuntimeDockTarget();
      if (!isDockPlacementSynced(dock)) {
        scheduleDockSync();
      } else {
        placement.syncHostLayout();
      }
      positionCacheAlertElements();
    }
    function scheduleHostDomMutationCheck() {
      if (disposed) return;
      const rafFn =
        (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame.bind(window)
          : null) || (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null);
      if (rafFn) {
        if (hostDomRafId) return;
        hostDomRafId = rafFn(() => {
          hostDomRafId = 0;
          flushHostDomMutationCheck();
        });
        return;
      }
      if (hostDomMicrotaskPending) return;
      hostDomMicrotaskPending = true;
      queueMicrotask(() => {
        hostDomMicrotaskPending = false;
        flushHostDomMutationCheck();
      });
    }
    const BENIGN_STREAM_TAGS = new Set(['SPAN', 'CODE', 'PRE', 'P', 'STRONG', 'EM', 'B', 'I', 'BR', 'LI', 'UL', 'OL', 'A', 'SMALL', 'MARK']);
    function isBenignStreamNode(node) {
      if (!node) return true;
      if (node.nodeType === 3) return true;
      if (node.nodeType !== 1) return false;
      const tag = String(node.tagName || '').toUpperCase();
      if (!BENIGN_STREAM_TAGS.has(tag)) return false;
      if (node.getAttribute?.('contenteditable') || node.getAttribute?.('role')) return false;
      if (node.getAttribute?.('data-cascade-id') || node.getAttribute?.('data-selected') || node.getAttribute?.('data-testid')) return false;
      const kids = node.childNodes;
      if (kids && kids.length > 8) return false;
      if (kids) {
        for (let i = 0; i < kids.length; i += 1) {
          const c = kids[i];
          if (c && c.nodeType !== 3 && !BENIGN_STREAM_TAGS.has(String(c.tagName || '').toUpperCase())) {
            return false;
          }
        }
      }
      return true;
    }
    function isPureBenignStreamingMutationBatch(records) {
      if (!Array.isArray(records) || records.length === 0) return false;
      if (
        panels.popoverOpen ||
        panels.tooltipOpen ||
        panels.multiOpen ||
        !cacheAlertToastEl.hasAttribute('hidden')
      ) {
        return false;
      }
      if (
        cachedComposerModelBtn?.isConnected &&
        records.some((r) => r?.target && cachedComposerModelBtn.contains?.(r.target))
      ) {
        return false;
      }
      if (!theme.hasObservedWorkbench()) return false;
      const zones = zoneManager.getActiveZoneEntries?.() || [];
      if (zones.length === 0 || !portalHost?.isConnected) return false;
      for (let i = 0; i < zones.length; i += 1) {
        const hEl = zones[i]?.host;
        if (!hEl?.isConnected || !hEl.parentElement) return false;
      }
      for (let i = 0; i < records.length; i += 1) {
        const r = records[i];
        if (!r || r.type !== 'childList') return false;
        const tgt = r.target;
        if (!tgt || tgt === document.body || tgt === document.documentElement) return false;
        if (tgt.getAttribute?.('role') === 'navigation' || tgt.getAttribute?.('data-testid')) return false;
        const added = r.addedNodes;
        if (added) {
          for (let j = 0; j < added.length; j += 1) {
            if (!isBenignStreamNode(added[j])) return false;
          }
        }
        const removed = r.removedNodes;
        if (removed) {
          for (let j = 0; j < removed.length; j += 1) {
            if (!isBenignStreamNode(removed[j])) return false;
          }
        }
      }
      return true;
    }

    placement.start();
    if (typeof MutationObserver !== 'undefined') {
      theme.start();
      if (document.body) {
        hostDomObserver = new MutationObserver((records) => {
          if (
            Array.isArray(records) &&
            records.length > 0 &&
            records.every((r) => zoneManager.isNodeManagedHost(r?.target) || r?.target === portalHost)
          ) {
            return;
          }
          if (isPureBenignStreamingMutationBatch(records)) {
            return;
          }
          scheduleHostDomMutationCheck();
        });
        scope.add(() => hostDomObserver.disconnect());
        hostDomObserver.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-cascade-id', 'data-selected'],
        });
      }
    }

    for (const [target, event, listener, options] of [
      [document, 'mousedown', onDocMouseDown, true],
      [document, 'keydown', onDocKeyDown],
      [document, 'focusin', onDocFocusIn],
      [document, 'visibilitychange', onVisibilityChange],
      [document, 'mouseleave', onDocMouseLeave],
      [window, 'pointermove', onWindowPointerMove, { passive: true }],
      [window, 'blur', onWindowBlur],
      [window, 'resize', onWindowResize],
      [window, 'popstate', onPopState],
    ]) {
      target.addEventListener?.(event, listener, options);
      scope.add(() => target.removeEventListener?.(event, listener, options));
    }
    navigator?.windowControlsOverlay?.addEventListener?.('geometrychange', onWindowResize);
    scope.add(() => navigator?.windowControlsOverlay?.removeEventListener?.('geometrychange', onWindowResize));

    const watchdogTimer = setInterval(() => {
      if (disposed) return;
      syncHostRouteIfChanged();
      syncHostSelectedModel({ renderIfChanged: true, allowFallbackScan: true });
      ensureWorkbenchThemeObserved();
      const dock = resolveRuntimeDockTarget();
      if (!isDockPlacementSynced(dock)) {
        ensureCapsuleDocked();
      }
    }, 1200);
    scope.add(() => clearInterval(watchdogTimer));

    renderCapsuleTelemetry();
    ensureCapsuleDocked();
    const allowMultiCarryOver = !multiBtn.hasAttribute('hidden');
    if (carryOverPopoverOpen) {
      setPopoverOpen(true, { instant: true });
    } else if (carryOverMultiPinnedOpen && allowMultiCarryOver) {
      setMultiOpen(true, { pinned: true, instant: true });
    } else if (carryOverMultiHoverOpen && allowMultiCarryOver) {
      setMultiOpen(true, { pinned: false, instant: true });
    } else if (carryOverTooltipOpen) {
      setTooltipOpen(true, { instant: true });
    }
    const stopPolling = startAsyncTelemetryLoop(2000);
    scope.add(stopPolling);

    const handle = {
      bundleVersion,
      [WINDOW_OVERLAY_METHODS.ensureAlive]() {
        if (disposed) return false;
        const dock = resolveRuntimeDockTarget();
        if (isDockPlacementSynced(dock)) {
          return true;
        }
        return ensureCapsuleDocked();
      },
      [WINDOW_OVERLAY_METHODS.syncHostRoute]() {
        if (disposed) return false;
        syncHostRouteIfChanged();
        return true;
      },
      [WINDOW_OVERLAY_METHODS.updateBridge]: sessionSync.updateBridge,
      getTelemetrySnapshot() {
        return telemetryStore.getState().telemetry;
      },
      getLastPointer() {
        return panels.getLastPointer();
      },
      [WINDOW_OVERLAY_METHODS.deliverRpc](responses) {
        if (disposed) return 0;
        return deliverCdpBridgeResponses(responses);
      },
      open() {
        setPopoverOpen(true);
      },
      close() {
        setPopoverOpen(false);
      },
      toggle() {
        setPopoverOpen(!panels.popoverOpen);
      },
      openMulti(pinned = true) {
        setMultiOpen(true, { pinned: Boolean(pinned) });
      },
      closeMulti() {
        setMultiOpen(false);
      },
      isOpen: () => panels.popoverOpen,
      isHoverOpen: () => panels.tooltipOpen,
      isMultiOpen: () => panels.multiOpen,
      isMultiHoverOpen: () => Boolean(panels.multiOpen && !panels.multiPinned),
      isMultiPinnedOpen: () => Boolean(panels.multiOpen && panels.multiPinned),
      getLayoutMode: placement.getLayoutMode,
      [WINDOW_OVERLAY_METHODS.getDockKind]: () => String(capsuleHost.getAttribute('data-dock') || ''),
      [WINDOW_OVERLAY_METHODS.getMountMode]: () => sessionSync.getMountMode(),
      [WINDOW_OVERLAY_METHODS.applyMountMode]: sessionSync.applyMountMode,
      [WINDOW_OVERLAY_METHODS.applySettings]: sessionSync.applySettings,
      [WINDOW_OVERLAY_METHODS.dispose]() {
        if (disposed) return;
        disposed = true;
        scope.dispose();
      },
    };

    scope.add(() => { if (window[WINDOW_OVERLAY_KEY] === handle) delete window[WINDOW_OVERLAY_KEY]; });
    window[WINDOW_OVERLAY_KEY] = handle;
    return handle;
  } catch (error) {
    disposed = true;
    scope.dispose();
    throw error;
  }
}
