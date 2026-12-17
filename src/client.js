window.__ModuleLoader__.load({
  id: "dsh-remote-claude",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require("react");
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;
    const useSyncExternalStore = React.useSyncExternalStore;

    const API_BASE = "/dsh-remote-claude/api";

    async function readJson(res) {
      const text = await res.text();
      let data = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
        }
      }
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      return data;
    }

    function isZh() {
      const lang =
        (typeof document !== "undefined" && document.documentElement?.lang) ||
        (typeof navigator !== "undefined" && navigator.language) ||
        "zh";
      return String(lang).toLowerCase().startsWith("zh");
    }

    const COPY = {
      zh: {
        title: "Remote Claude",
        subtitle: "通过 SSH 与反向隧道 MCP 桥驱动远端主机上的 Claude Code，保留 DSH 本机审批、沙箱与 diff 体验",
        loading: "正在加载配置…",
        loadFailed: "无法加载 Remote Claude 配置：",
        saved: "配置已保存并立即生效",
        saveFailed: "保存失败：",
        probed: "模型列表探测完成",
        probeFailed: "探测失败：",
        probeFailedFor: (name, reason) => `${name}：${reason}`,
        boxUnavailable: (reason) => `未加载：${reason}`,
        modelsCardTitle: "模型列表与探测",
        simplifyTitle: "简化模型列表（每族仅保留最新型号）",
        simplifyDesc:
          "开启后，对话窗模型选择器中每种 Claude 模型仅保留最新版本（例如 Opus 仅保留最新代次）。已固定旧模型的历史会话仍可正常继续对话。",
        probeAll: "立即探测最新模型",
        probing: "探测中…",
        routingCardTitle: "路由与运行参数",
        routeLabel: "默认路由策略",
        routeAuto: "auto（自动：本地 A / 同机 B / 跨机 C / 回退 D）",
        routeBridge: "bridge（优先走 MCP 隧道桥）",
        routeDirect: "direct（仅远端原生工具，关闭桥）",
        cwdMapTitle: "同机 dsh-remote 目录映射（路由 B）",
        cwdMapDesc: "当工作区与远端 Claude 在同一台机器时，自动映射真实远端目录，免开隧道。",
        permLabel: "权限模式",
        permDsh: "跟随 DSH 会话权限（推荐）",
        commandLabel: "默认远端 claude 命令",
        maxProcLabel: "单机最大并发进程数",
        idleTimeoutLabel: "单轮无输出超时（秒）",
        processIdleLabel: "空闲进程回收时间（秒）",
        autocompactLabel: "远端自动压缩阈值（--autocompact）",
        autocompactDesc: "留空使用默认策略；填 auto 或 >=100000 的 token 数（如 150000 / 200k）可更早触发远端压缩。",
        autocompactPh: "默认（留空 / auto / 150000）",
        debugLabel: "调试日志（脱敏）",
        boxesCardTitle: "SSH 远端主机（Boxes）",
        boxesDesc:
          "每台主机独立注册为模型选择器中的 Remote Claude (<名称>)。开启 MCP 隧道桥后，该主机上的 Claude 可调用本机 DSH 工具（仍受审批约束）；非完全信任主机请关闭桥开关。",
        noBoxes: "尚未配置 SSH 主机，请在下方添加。",
        bridgeOn: "MCP 隧道桥：开启",
        bridgeOff: "MCP 隧道桥：关闭",
        modelsCount: (shown, total, probed) =>
          `选择器显示 ${shown} 个（共 ${total} 个，已探测 ${probed} 个）`,
        probeOne: "探测模型",
        refreshQuota: "重新读取",
        refreshingQuota: "读取中…",
        quotaPassiveHint: "数据来自 Claude Code 对话时自带的限额信息，每轮对话后自动更新，不会额外请求 Anthropic。",
        compactNotice: (span) =>
          `远端 Claude 最近已自动压缩上下文${span}；同主机续聊或 fork 会自动继承，切到其他模型前建议先在 DSH 执行 /compact。`,
        quotaTitle: "Claude 额度",
        quota5h: "5 小时窗口",
        quota7d: "7 天总计",
        quotaModelWeekly: (m) => `${m} 周限额`,
        quotaExtra: "Extra Usage",
        quotaExtraOn: "已开启",
        quotaExtraOff: "未开启",
        quotaExtraCapped: "已达上限",
        quotaNoData: "暂无额度数据：用此主机完成一轮对话后自动显示",
        quotaLoading: "读取中…",
        quotaStale: "稍旧",
        quotaUpdatedJustNow: "刚刚更新",
        quotaUpdatedMinsAgo: (m) => `更新于 ${m} 分钟前`,
        quotaUpdatedHoursAgo: (hr) => `更新于 ${hr} 小时前`,
        quotaResetsNow: "即将重置",
        quotaResetsIn: (hr, m) => (hr > 0 ? `${hr}h ${m}m 后重置` : `${m}m 后重置`),
        quotaResetsAt: (s) => `${s} 重置`,
        remove: "移除",
        addBoxTitle: "添加 SSH 主机",
        namePh: "名称（如 dev-server）",
        hostPh: "SSH 目标（如 user@<host>）",
        addBtn: "添加主机",
        saveBtn: "保存并立即生效",
        saving: "保存中…",
        summaryText: (boxes, simplified) =>
          `${boxes} 台主机 · ${simplified ? "简化模型列表（仅最新型号）" : "完整模型列表"}`,
      },
      en: {
        title: "Remote Claude",
        subtitle:
          "Drive Claude Code on remote SSH hosts via a loopback MCP tunnel bridge while keeping DSH approvals, sandboxing, and diffs.",
        loading: "Loading settings…",
        loadFailed: "Failed to load Remote Claude settings: ",
        saved: "Settings saved and applied live",
        saveFailed: "Save failed: ",
        probed: "Model probe completed",
        probeFailed: "Probe failed: ",
        probeFailedFor: (name, reason) => `${name}: ${reason}`,
        boxUnavailable: (reason) => `Not loaded: ${reason}`,
        modelsCardTitle: "Model Catalog & Discovery",
        simplifyTitle: "Simplify model list (latest version per family only)",
        simplifyDesc:
          "When enabled, the conversation model picker shows only the newest version of each Claude model family (e.g. latest Opus only). Existing sessions pinned to older models keep working.",
        probeAll: "Probe latest models now",
        probing: "Probing…",
        routingCardTitle: "Routing & Runtime",
        routeLabel: "Routing mode",
        routeAuto: "auto (Local -> A / Same-host -> B / Cross-host -> C / Fallback -> D)",
        routeBridge: "bridge (prefer MCP tunnel bridge)",
        routeDirect: "direct (remote native tools only)",
        cwdMapTitle: "Same-host dsh-remote cwd mapping (Route B)",
        cwdMapDesc: "Map same-host dsh-remote mirror workspaces directly to their real remote path without tunneling.",
        permLabel: "Permission mode",
        permDsh: "Follow DSH session access mode (recommended)",
        commandLabel: "Default remote claude command",
        maxProcLabel: "Max concurrent processes per box",
        idleTimeoutLabel: "Turn idle timeout (seconds)",
        processIdleLabel: "Idle process reap timeout (seconds)",
        autocompactLabel: "Remote auto-compact (--autocompact)",
        autocompactDesc: "Leave empty for CLI default; enter 'auto' or tokens >= 100000 (e.g. 150000 / 200k) to compact earlier.",
        autocompactPh: "default (empty / auto / 150000)",
        debugLabel: "Debug logs (redacted)",
        boxesCardTitle: "SSH Remote Boxes",
        boxesDesc:
          "Each box registers as Remote Claude (<Name>) in the model picker. Enabling the MCP tunnel bridge lets Claude on that host invoke DSH tools (still governed by DSH approvals); disable on untrusted hosts.",
        noBoxes: "No SSH boxes configured yet. Add one below.",
        bridgeOn: "MCP Bridge: ON",
        bridgeOff: "MCP Bridge: OFF",
        modelsCount: (shown, total, probed) =>
          `Showing ${shown} in picker (${total} total, ${probed} probed)`,
        probeOne: "Probe",
        refreshQuota: "Reload",
        refreshingQuota: "Reloading…",
        quotaPassiveHint: "Taken from the rate-limit info Claude Code reports during conversations; updates after each turn with no extra Anthropic requests.",
        compactNotice: (span) =>
          `Remote Claude recently auto-compacted${span}; continuing or forking on this host inherits it. Run /compact in DSH before switching models.`,
        quotaTitle: "Claude Quota",
        quota5h: "5-hour window",
        quota7d: "Weekly total",
        quotaModelWeekly: (m) => `${m} weekly`,
        quotaExtra: "Extra Usage",
        quotaExtraOn: "Enabled",
        quotaExtraOff: "Off",
        quotaExtraCapped: "Limit reached",
        quotaNoData: "No quota data yet: finish one turn on this host",
        quotaLoading: "Loading…",
        quotaStale: "Stale",
        quotaUpdatedJustNow: "Updated just now",
        quotaUpdatedMinsAgo: (m) => `Updated ${m}m ago`,
        quotaUpdatedHoursAgo: (hr) => `Updated ${hr}h ago`,
        quotaResetsNow: "Resets soon",
        quotaResetsIn: (hr, m) => (hr > 0 ? `Resets in ${hr}h ${m}m` : `Resets in ${m}m`),
        quotaResetsAt: (s) => `Resets ${s}`,
        remove: "Remove",
        addBoxTitle: "Add SSH Box",
        namePh: "Name (e.g. dev-server)",
        hostPh: "SSH host (e.g. user@<host>)",
        addBtn: "Add box",
        saveBtn: "Save & Apply Live",
        saving: "Saving…",
        summaryText: (boxes, simplified) =>
          `${boxes} box(es) · ${simplified ? "Simplified catalog (latest per family)" : "Full catalog"}`,
      },
    };

    const S = {
      root: {
        display: "flex",
        flexDirection: "column",
        gap: "16px",
        maxWidth: "780px",
        padding: "4px 0 24px",
        color: "var(--dsw-alias-label-primary, inherit)",
        fontSize: "13px",
      },
      header: { display: "flex", flexDirection: "column", gap: "4px" },
      h2: { margin: 0, fontSize: "18px", fontWeight: 600 },
      sub: { margin: 0, fontSize: "12px", opacity: 0.72, lineHeight: 1.45 },
      card: {
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22))",
        borderRadius: "10px",
        padding: "14px 16px",
        background: "var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.06))",
        display: "flex",
        flexDirection: "column",
        gap: "12px",
      },
      cardTitle: { margin: 0, fontSize: "14px", fontWeight: 600 },
      row: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "12px",
        flexWrap: "wrap",
      },
      col: { display: "flex", flexDirection: "column", gap: "3px", flex: "1 1 260px" },
      label: { fontWeight: 500, fontSize: "13px" },
      desc: { fontSize: "12px", opacity: 0.72, lineHeight: 1.45 },
      input: {
        padding: "6px 9px",
        borderRadius: "6px",
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))",
        background: "var(--dsw-alias-bg-base, transparent)",
        color: "inherit",
        fontSize: "12.5px",
        minWidth: "160px",
      },
      btn: {
        padding: "6px 12px",
        borderRadius: "6px",
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))",
        background: "transparent",
        color: "inherit",
        fontSize: "12px",
        fontWeight: 500,
        cursor: "pointer",
      },
      btnPrimary: {
        padding: "7px 14px",
        borderRadius: "6px",
        border: "none",
        background: "var(--dsw-alias-brand-primary, #d97757)",
        color: "var(--dsw-alias-label-primary-inverted, #fff)",
        fontSize: "12.5px",
        fontWeight: 600,
        cursor: "pointer",
      },
      chipWrap: { display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "4px" },
      chip: {
        fontSize: "11px",
        padding: "2px 8px",
        borderRadius: "999px",
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))",
        background: "var(--dsw-alias-bg-base, rgba(128,128,128,0.08))",
      },
      boxRow: {
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2))",
        borderRadius: "8px",
        padding: "10px 12px",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      },
      noticeOk: {
        fontSize: "12px",
        padding: "8px 10px",
        borderRadius: "6px",
        background: "rgba(34,197,94,0.12)",
        border: "1px solid rgba(34,197,94,0.35)",
      },
      noticeErr: {
        fontSize: "12px",
        padding: "8px 10px",
        borderRadius: "6px",
        background: "rgba(239,68,68,0.12)",
        border: "1px solid rgba(239,68,68,0.35)",
      },
      quotaWrap: {
        position: "relative",
        display: "inline-flex",
        alignItems: "center",
      },
      quotaPill: {
        display: "inline-flex",
        alignItems: "center",
        gap: "6px",
        padding: "2px 9px",
        borderRadius: "999px",
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))",
        background: "var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.08))",
        color: "var(--dsw-alias-label-primary, inherit)",
        fontSize: "11.5px",
        lineHeight: 1.4,
        cursor: "pointer",
        whiteSpace: "nowrap",
      },
      quotaPopover: {
        position: "absolute",
        bottom: "calc(100% + 8px)",
        left: 0,
        zIndex: 1000,
        width: "300px",
        maxWidth: "calc(100vw - 32px)",
        padding: "12px 14px",
        borderRadius: "10px",
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))",
        // Use only documented DSH theme tokens (light + dark): `--dsw-alias-bg-overlay` is the
        // popover surface. Undocumented tokens (e.g. `--dsw-alias-bg-layer-3`) may resolve to a
        // dark-only value and render black-on-black in light mode.
        background: "var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)))",
        color: "var(--dsw-alias-label-primary)",
        boxShadow: "0 10px 28px rgba(0,0,0,0.18)",
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        fontSize: "12px",
      },
      quotaBarTrack: {
        width: "100%",
        height: "6px",
        borderRadius: "999px",
        background: "rgba(128,128,128,0.2)",
        overflow: "hidden",
      },
      quotaInlineBox: {
        display: "flex",
        flexDirection: "column",
        gap: "6px",
        paddingTop: "6px",
        borderTop: "1px dashed var(--dsw-alias-border-l1, rgba(128,128,128,0.2))",
      },
    };

    function percentColor(pct) {
      if (pct >= 90) return "#ef4444";
      if (pct >= 75) return "#f59e0b";
      return "#22c55e";
    }

    function formatWindowLabel(w, t) {
      if (w.kind === "session") return t.quota5h;
      if (w.kind === "weekly") return t.quota7d;
      if (w.model) return t.quotaModelWeekly(w.model);
      return w.label;
    }

    function formatResetTime(resetsAt, t) {
      if (!resetsAt || typeof resetsAt !== "number") return "";
      const diff = resetsAt - Date.now();
      if (diff <= 60_000) return t.quotaResetsNow;
      if (diff < 24 * 3_600_000) {
        const totalMins = Math.round(diff / 60_000);
        const hr = Math.floor(totalMins / 60);
        const m = totalMins % 60;
        return t.quotaResetsIn(hr, m);
      }
      try {
        const locale = isZh() ? "zh-CN" : "en-US";
        const fmt = new Intl.DateTimeFormat(locale, {
          weekday: "short",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).format(new Date(resetsAt));
        return t.quotaResetsAt(fmt);
      } catch {
        return "";
      }
    }

    function formatFetchedAgo(fetchedAt, t) {
      if (!fetchedAt) return "";
      const mins = Math.floor(Math.max(0, Date.now() - fetchedAt) / 60_000);
      if (mins < 1) return t.quotaUpdatedJustNow;
      if (mins < 60) return t.quotaUpdatedMinsAgo(mins);
      return t.quotaUpdatedHoursAgo(Math.floor(mins / 60));
    }

    function renderUsageBars(usage, t, compact) {
      const windows = (usage && Array.isArray(usage.windows)) ? usage.windows : [];
      if (windows.length === 0) {
        return h(
          "div",
          { style: { fontSize: "11.5px", opacity: 0.72 } },
          usage && usage.refreshing
            ? t.quotaLoading
            : (usage && usage.error) || t.quotaNoData,
        );
      }

      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: compact ? "6px" : "8px" } },
        windows.map((w, idx) => {
          const pct = Math.round(w.usedPercent || 0);
          const color = percentColor(pct);
          const resetText = formatResetTime(w.resetsAt, t);
          return h(
            "div",
            { key: `${w.label}-${idx}`, style: { display: "flex", flexDirection: "column", gap: "3px" } },
            h(
              "div",
              { style: { display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "8px" } },
              h("span", { style: { fontWeight: 500, fontSize: compact ? "11.5px" : "12px" } }, formatWindowLabel(w, t)),
              h(
                "span",
                { style: { fontSize: "11.5px", display: "flex", gap: "6px", alignItems: "baseline" } },
                resetText ? h("span", { style: { opacity: 0.65, fontSize: "11px" } }, resetText) : null,
                h("strong", { style: { color, fontVariantNumeric: "tabular-nums" } }, `${pct}%`),
              ),
            ),
            h(
              "div",
              { style: S.quotaBarTrack },
              h("div", {
                style: {
                  width: `${Math.max(0, Math.min(100, pct))}%`,
                  height: "100%",
                  borderRadius: "999px",
                  background: color,
                  transition: "width 0.25s ease",
                },
              }),
            ),
          );
        }),
        usage.credits
          ? h(
              "div",
              {
                style: {
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: "11.5px",
                  paddingTop: "2px",
                  opacity: 0.85,
                },
              },
              h("span", null, t.quotaExtra),
              h(
                "span",
                null,
                `${
                  usage.credits.capped
                    ? t.quotaExtraCapped
                    : usage.credits.enabled
                      ? t.quotaExtraOn
                      : t.quotaExtraOff
                }${
                  usage.credits.used
                    ? ` · ${usage.credits.used}${usage.credits.limit ? ` / ${usage.credits.limit}` : ""}`
                    : ""
                }`,
              ),
            )
          : null,
        usage.error
          ? h(
              "div",
              { style: { fontSize: "11px", color: "#f59e0b", opacity: 0.9, lineHeight: 1.35 } },
              usage.error,
            )
          : null,
      );
    }

    function readRemoteClaudeSessionKey(ctx, sessionId) {
      if (!ctx || !sessionId) return "|0";
      let provider;
      try {
        const live = ctx.modelDirectories?.directoryFor?.(sessionId)?.store?.getSnapshot?.()?.current?.provider;
        if (live !== undefined) {
          provider = live;
        }
      } catch {
        // Unbound session in this tab; fall back to cold session list projection.
      }

      let running = false;
      try {
        const summary = ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId];
        if (summary) {
          running = Boolean(summary.running);
          if (provider === undefined) {
            const sel = summary.projectionValues?.modelSelection;
            provider = sel?.next?.provider ?? sel?.lastUsed?.provider;
          }
        }
      } catch {
        // Ignore disposed store reads.
      }

      const matched =
        typeof provider === "string" && provider.startsWith("remote-claude-") ? provider : "";
      return `${matched}|${running ? "1" : "0"}`;
    }

    function useRemoteClaudeSessionState(ctx, sessionId) {
      const subscribe = useCallback(
        (fn) => {
          const offs = [];
          try {
            const offDir = ctx?.modelDirectories?.directoryFor?.(sessionId)?.store?.subscribe?.(fn);
            if (typeof offDir === "function") offs.push(offDir);
          } catch {
            // Unbound session; list subscription below still fires on selection changes.
          }
          try {
            const offList = ctx?.sessions?.list?.subscribe?.(fn);
            if (typeof offList === "function") offs.push(offList);
          } catch {
            // Ignore.
          }
          return () => {
            for (const off of offs) {
              try {
                off();
              } catch {
                // Ignore.
              }
            }
          };
        },
        [ctx, sessionId],
      );

      const getSnap = useCallback(() => readRemoteClaudeSessionKey(ctx, sessionId), [ctx, sessionId]);

      let key;
      if (typeof useSyncExternalStore === "function") {
        key = useSyncExternalStore(subscribe, getSnap, getSnap);
      } else {
        const [val, setVal] = useState(getSnap);
        useEffect(() => {
          setVal(getSnap());
          return subscribe(() => setVal(getSnap()));
        }, [subscribe, getSnap]);
        key = val;
      }

      const sep = key.indexOf("|");
      return {
        providerId: sep > 0 ? key.slice(0, sep) : null,
        running: key.slice(sep + 1) === "1",
      };
    }

    function RemoteClaudeQuotaPill({ sessionId, ctx }) {
      const t = isZh() ? COPY.zh : COPY.en;
      const { providerId, running } = useRemoteClaudeSessionState(ctx, sessionId);
      const [usage, setUsage] = useState(null);
      const [open, setOpen] = useState(false);
      const [manualBusy, setManualBusy] = useState(false);
      const wrapRef = useRef(null);
      const prevRunningRef = useRef(running);

      const fetchCached = useCallback(async (pid) => {
        if (!pid) return null;
        try {
          const data = await readJson(
            await fetch(`${API_BASE}/usage?provider=${encodeURIComponent(pid)}`),
          );
          setUsage(data);
          return data;
        } catch {
          return null;
        }
      }, []);

      // Initial cache read when switching onto a Remote Claude provider (zero Anthropic traffic).
      useEffect(() => {
        if (!providerId) {
          setOpen(false);
          setUsage(null);
          return;
        }
        let cancelled = false;
        let followTimer;
        void fetchCached(providerId).then((data) => {
          if (!cancelled && data && data.refreshing) {
            followTimer = setTimeout(() => {
              if (!cancelled) void fetchCached(providerId);
            }, 2500);
          }
        });
        return () => {
          cancelled = true;
          if (followTimer) clearTimeout(followTimer);
        };
      }, [providerId, fetchCached]);

      // When a turn finishes (`running: true -> false`), re-read server cache to display any post-turn refresh.
      useEffect(() => {
        const wasRunning = prevRunningRef.current;
        prevRunningRef.current = running;
        if (!providerId || !wasRunning || running) return;
        const t1 = setTimeout(() => void fetchCached(providerId), 600);
        const t2 = setTimeout(() => void fetchCached(providerId), 3000);
        const t3 = setTimeout(() => void fetchCached(providerId), 7000);
        return () => {
          clearTimeout(t1);
          clearTimeout(t2);
          clearTimeout(t3);
        };
      }, [providerId, running, fetchCached]);

      // Dismiss popover on outside click or Escape key.
      useEffect(() => {
        if (!open) return;
        const onDown = (e) => {
          if (wrapRef.current && !wrapRef.current.contains(e.target)) {
            setOpen(false);
          }
        };
        const onKey = (e) => {
          if (e.key === "Escape") setOpen(false);
        };
        document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey);
        return () => {
          document.removeEventListener("mousedown", onDown);
          document.removeEventListener("keydown", onKey);
        };
      }, [open]);

      // STRICT visibility gate: render NOTHING when current session is not using a remote-claude-* model.
      if (!providerId) {
        return null;
      }

      const handleManualRefresh = async () => {
        setManualBusy(true);
        try {
          const data = await readJson(
            await fetch(`${API_BASE}/usage/refresh`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ providerId }),
            }),
          );
          setUsage(data);
        } catch {
          // Keep previous snapshot on network error.
        } finally {
          setManualBusy(false);
        }
      };

      const windows = (usage && Array.isArray(usage.windows)) ? usage.windows : [];
      const win5h = windows.find((w) => w.kind === "session") || windows[0];
      const win7d = windows.find((w) => w.kind === "weekly") || (windows.length > 1 ? windows[1] : undefined);
      const maxPct = windows.reduce((acc, w) => Math.max(acc, w.usedPercent || 0), 0);
      const dotColor = windows.length > 0 ? percentColor(maxPct) : "rgba(148,163,184,0.7)";

      let pillText = t.quotaTitle;
      if (windows.length > 0) {
        const parts = [];
        if (win5h) parts.push(`5h ${Math.round(win5h.usedPercent)}%`);
        if (win7d && win7d !== win5h) parts.push(`7d ${Math.round(win7d.usedPercent)}%`);
        pillText = parts.join(" · ");
      } else if (usage && usage.refreshing) {
        pillText = t.quotaLoading;
      }

      return h(
        "div",
        { ref: wrapRef, style: S.quotaWrap },
        h(
          "button",
          {
            type: "button",
            style: S.quotaPill,
            title: usage && usage.boxName ? `Remote Claude (${usage.boxName})` : t.quotaTitle,
            onClick: () => {
              const next = !open;
              setOpen(next);
              if (next) void fetchCached(providerId);
            },
          },
          h("span", {
            style: {
              width: "7px",
              height: "7px",
              borderRadius: "999px",
              background: dotColor,
              display: "inline-block",
              flexShrink: 0,
            },
          }),
          h("span", { style: { fontVariantNumeric: "tabular-nums" } }, pillText),
          usage && usage.stale
            ? h("span", { style: { opacity: 0.6, fontSize: "10.5px" } }, `· ${t.quotaStale}`)
            : null,
        ),
        open
          ? h(
              "div",
              { style: S.quotaPopover },
              h(
                "div",
                { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" } },
                h(
                  "div",
                  { style: { display: "flex", flexDirection: "column", gap: "1px" } },
                  h(
                    "strong",
                    { style: { fontSize: "12.5px" } },
                    usage && usage.boxName ? `Remote Claude (${usage.boxName})` : t.quotaTitle,
                  ),
                  usage && usage.fetchedAt
                    ? h(
                        "span",
                        { style: { fontSize: "11px", opacity: 0.65 } },
                        `${formatFetchedAgo(usage.fetchedAt, t)}${usage.stale ? ` · ${t.quotaStale}` : ""}`,
                      )
                    : null,
                ),
                h(
                  "button",
                  {
                    type: "button",
                    style: { ...S.btn, padding: "3px 8px", fontSize: "11px" },
                    disabled: manualBusy || Boolean(usage && usage.refreshing),
                    onClick: () => void handleManualRefresh(),
                  },
                  manualBusy || (usage && usage.refreshing) ? t.refreshingQuota : t.refreshQuota,
                ),
              ),
              renderUsageBars(usage, t, false),
              usage && usage.lastCompact
                ? h(
                    "div",
                    {
                      style: {
                        fontSize: "10.5px",
                        lineHeight: 1.4,
                        padding: "6px 8px",
                        borderRadius: "6px",
                        background: "var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.1))",
                        color: "var(--dsw-alias-label-secondary)",
                      },
                    },
                    t.compactNotice(
                      typeof usage.lastCompact.preTokens === "number" &&
                        typeof usage.lastCompact.postTokens === "number"
                        ? ` (${Math.round(usage.lastCompact.preTokens / 1000)}k → ${Math.round(usage.lastCompact.postTokens / 1000)}k)`
                        : "",
                    ),
                  )
                : null,
              h(
                "div",
                { style: { fontSize: "10.5px", lineHeight: 1.4, color: "var(--dsw-alias-label-secondary)" } },
                t.quotaPassiveHint,
              ),
            )
          : null,
      );
    }

    /**
     * Whole-number field that lets the user type freely: intermediate text such as "" or "1" stays in a
     * local draft, valid values are reported at once, and the text is normalized when focus leaves.
     */
    function NumberField({ value, min, max, style, onCommit }) {
      const [draft, setDraft] = useState(null);
      const parse = (text) => (/^\d+$/.test(text.trim()) ? Number(text) : NaN);
      return h("input", {
        type: "number",
        min,
        max,
        step: 1,
        value: draft === null ? String(value) : draft,
        style,
        onChange: (e) => {
          const text = e.target.value;
          setDraft(text);
          const n = parse(text);
          if (n >= min && n <= max) onCommit(n);
        },
        onBlur: () => {
          if (draft === null) return;
          const n = parse(draft);
          if (!Number.isNaN(n)) onCommit(Math.max(min, Math.min(max, n)));
          setDraft(null);
        },
      });
    }

    function RemoteClaudeSettings() {
      const t = isZh() ? COPY.zh : COPY.en;
      const [loading, setLoading] = useState(true);
      const [saving, setSaving] = useState(false);
      const [probing, setProbing] = useState(false);
      const [notice, setNotice] = useState(null);
      const [config, setConfig] = useState({
        route: "auto",
        dshRemoteCwdMapping: true,
        simplifyModels: true,
        command: "claude",
        permissionMode: "dsh",
        idleTimeoutMs: 1_800_000,
        processIdleMs: 1_800_000,
        maxProcesses: 2,
        autocompact: "",
        debug: false,
      });
      const [boxes, setBoxes] = useState([]);
      const [usageByProvider, setUsageByProvider] = useState({});
      const [refreshingUsage, setRefreshingUsage] = useState({});
      const [newName, setNewName] = useState("");
      const [newHost, setNewHost] = useState("");
      const [newBridge, setNewBridge] = useState(true);

      const loadUsageAll = useCallback(async () => {
        try {
          const data = await readJson(await fetch(`${API_BASE}/usage`));
          const map = {};
          for (const item of data.boxes || []) {
            if (item && item.providerId) {
              map[item.providerId] = item;
            }
          }
          setUsageByProvider(map);
        } catch {
          // Non-fatal in settings view.
        }
      }, []);

      const load = useCallback(async () => {
        try {
          const data = await readJson(await fetch(`${API_BASE}/settings`));
          setConfig(data.config);
          setBoxes(data.boxes || []);
          void loadUsageAll();
        } catch (err) {
          setNotice({ kind: "err", text: t.loadFailed + (err?.message || String(err)) });
        } finally {
          setLoading(false);
        }
      }, [loadUsageAll]);

      const refreshBoxUsage = async (providerId) => {
        if (!providerId) return;
        setRefreshingUsage((prev) => ({ ...prev, [providerId]: true }));
        try {
          const data = await readJson(
            await fetch(`${API_BASE}/usage/refresh`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ providerId }),
            }),
          );
          if (data && data.providerId) {
            setUsageByProvider((prev) => ({ ...prev, [data.providerId]: data }));
          }
        } catch {
          // Ignore transient refresh failure.
        } finally {
          setRefreshingUsage((prev) => ({ ...prev, [providerId]: false }));
        }
      };

      useEffect(() => {
        void load();
      }, [load]);

      /**
       * Save only the given settings. Unsaved edits elsewhere on the page are neither sent nor lost, and
       * the page shows a switch as changed only after the server accepted it. Resolves to success.
       */
      const persist = async (patch) => {
        setSaving(true);
        setNotice(null);
        try {
          const payload = { ...patch };
          if (patch.boxes) {
            payload.boxes = patch.boxes.map((b) => ({
              name: b.name,
              host: b.host,
              bridge: b.bridge,
              command: b.command || "",
              models: b.models || [],
            }));
          }
          const data = await readJson(
            await fetch(`${API_BASE}/settings`, {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            }),
          );
          const savedKeys = Object.keys(patch).filter((k) => k in data.config);
          setConfig((prev) => {
            const next = { ...prev };
            for (const k of savedKeys) next[k] = data.config[k];
            return next;
          });
          setBoxes(data.boxes || []);
          setNotice({ kind: "ok", text: t.saved });
          return true;
        } catch (err) {
          setNotice({ kind: "err", text: t.saveFailed + (err?.message || String(err)) });
          return false;
        } finally {
          setSaving(false);
        }
      };

      const runProbe = async (providerId) => {
        setProbing(true);
        setNotice(null);
        try {
          const data = await readJson(
            await fetch(`${API_BASE}/probe`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(providerId ? { providerId } : {}),
            }),
          );
          const nextBoxes = data.boxes || [];
          setBoxes(nextBoxes);
          const failed = nextBoxes.filter(
            (b) => b.probeError && (!providerId || b.providerId === providerId),
          );
          setNotice(
            failed.length > 0
              ? {
                  kind: "err",
                  text:
                    t.probeFailed + failed.map((b) => t.probeFailedFor(b.name, b.probeError)).join("; "),
                }
              : { kind: "ok", text: t.probed },
          );
        } catch (err) {
          setNotice({ kind: "err", text: t.probeFailed + (err?.message || String(err)) });
        } finally {
          setProbing(false);
        }
      };

      if (loading) {
        return h("div", { style: S.root }, h("p", { style: S.desc }, t.loading));
      }

      const addBox = async () => {
        const name = newName.trim();
        const host = newHost.trim();
        if (!name || !host) return;
        const nextBoxes = [
          ...boxes,
          { name, host, bridge: newBridge, command: "", models: [], listedModels: [], allModelsCount: 0, probedCount: 0 },
        ];
        // Keep the typed values when the server rejects them.
        if (await persist({ boxes: nextBoxes })) {
          setNewName("");
          setNewHost("");
          setNewBridge(true);
        }
      };

      return h(
        "div",
        { style: S.root },
        h(
          "div",
          { style: S.header },
          h("h2", { style: S.h2 }, t.title),
          h("p", { style: S.sub }, t.subtitle),
        ),
        notice
          ? h("div", { style: notice.kind === "ok" ? S.noticeOk : S.noticeErr }, notice.text)
          : null,

        // Card 1: Model catalog & simplifyModels
        h(
          "div",
          { style: S.card },
          h(
            "div",
            { style: S.row },
            h("h3", { style: S.cardTitle }, t.modelsCardTitle),
            h(
              "button",
              {
                type: "button",
                style: S.btn,
                disabled: probing,
                onClick: () => void runProbe(),
              },
              probing ? t.probing : t.probeAll,
            ),
          ),
          h(
            "label",
            { style: { ...S.row, cursor: "pointer" } },
            h(
              "div",
              { style: S.col },
              h("span", { style: S.label }, t.simplifyTitle),
              h("span", { style: S.desc }, t.simplifyDesc),
            ),
            h("input", {
              type: "checkbox",
              checked: Boolean(config.simplifyModels),
              disabled: saving,
              onChange: (e) => void persist({ simplifyModels: Boolean(e.target.checked) }),
            }),
          ),
        ),

        // Card 2: SSH Boxes
        h(
          "div",
          { style: S.card },
          h("h3", { style: S.cardTitle }, t.boxesCardTitle),
          h("div", { style: S.desc }, t.boxesDesc),
          boxes.length === 0
            ? h("div", { style: S.desc }, t.noBoxes)
            : boxes.map((b, idx) =>
                h(
                  "div",
                  { key: b.providerId || b.name || idx, style: S.boxRow },
                  h(
                    "div",
                    { style: S.row },
                    h(
                      "div",
                      { style: S.col },
                      h("span", { style: S.label }, `${b.name}  (${b.host})`),
                      b.mountError || b.probeError
                        ? h(
                            "span",
                            { style: { ...S.desc, color: "#f59e0b", opacity: 1 } },
                            b.mountError ? t.boxUnavailable(b.mountError) : t.probeFailed + b.probeError,
                          )
                        : null,
                      h(
                        "span",
                        { style: S.desc },
                        t.modelsCount(
                          (b.listedModels || []).length,
                          b.allModelsCount || 0,
                          b.probedCount || 0,
                        ),
                      ),
                    ),
                    h(
                      "div",
                      { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
                      h(
                        "button",
                        {
                          type: "button",
                          style: S.btn,
                          disabled: saving,
                          onClick: () => {
                            const nextBoxes = boxes.map((item, i) =>
                              i === idx ? { ...item, bridge: !item.bridge } : item,
                            );
                            void persist({ boxes: nextBoxes });
                          },
                        },
                        b.bridge ? t.bridgeOn : t.bridgeOff,
                      ),
                      b.providerId
                        ? h(
                            "button",
                            {
                              type: "button",
                              style: S.btn,
                              disabled: probing,
                              onClick: () => void runProbe(b.providerId),
                            },
                            t.probeOne,
                          )
                        : null,
                      b.providerId
                        ? h(
                            "button",
                            {
                              type: "button",
                              style: S.btn,
                              disabled: Boolean(refreshingUsage[b.providerId]),
                              onClick: () => void refreshBoxUsage(b.providerId),
                            },
                            refreshingUsage[b.providerId] ? t.refreshingQuota : t.refreshQuota,
                          )
                        : null,
                      h(
                        "button",
                        {
                          type: "button",
                          style: S.btn,
                          disabled: saving,
                          onClick: () => {
                            const nextBoxes = boxes.filter((_, i) => i !== idx);
                            void persist({ boxes: nextBoxes });
                          },
                        },
                        t.remove,
                      ),
                    ),
                  ),
                  (b.listedModels || []).length > 0
                    ? h(
                        "div",
                        { style: S.chipWrap },
                        b.listedModels.map((m) =>
                          h("span", { key: m.id, style: S.chip, title: m.id }, m.name),
                        ),
                      )
                    : null,
                  b.providerId && usageByProvider[b.providerId]
                    ? h(
                        "div",
                        { style: S.quotaInlineBox },
                        renderUsageBars(usageByProvider[b.providerId], t, true),
                      )
                    : null,
                ),
              ),
          h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: "8px", paddingTop: "6px" } },
            h("span", { style: S.label }, t.addBoxTitle),
            h(
              "div",
              { style: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" } },
              h("input", {
                type: "text",
                placeholder: t.namePh,
                value: newName,
                style: S.input,
                onChange: (e) => setNewName(e.target.value),
              }),
              h("input", {
                type: "text",
                placeholder: t.hostPh,
                value: newHost,
                style: { ...S.input, minWidth: "210px" },
                onChange: (e) => setNewHost(e.target.value),
              }),
              h(
                "label",
                { style: { display: "flex", alignItems: "center", gap: "4px", fontSize: "12px" } },
                h("input", {
                  type: "checkbox",
                  checked: newBridge,
                  onChange: (e) => setNewBridge(Boolean(e.target.checked)),
                }),
                newBridge ? t.bridgeOn : t.bridgeOff,
              ),
              h(
                "button",
                {
                  type: "button",
                  style: S.btn,
                  disabled: saving || !newName.trim() || !newHost.trim(),
                  onClick: () => void addBox(),
                },
                t.addBtn,
              ),
            ),
          ),
        ),

        // Card 3: Routing & runtime settings
        h(
          "div",
          { style: S.card },
          h("h3", { style: S.cardTitle }, t.routingCardTitle),
          h(
            "div",
            { style: S.row },
            h("span", { style: S.label }, t.routeLabel),
            h(
              "select",
              {
                value: config.route,
                style: S.input,
                onChange: (e) => setConfig({ ...config, route: e.target.value }),
              },
              h("option", { value: "auto" }, t.routeAuto),
              h("option", { value: "bridge" }, t.routeBridge),
              h("option", { value: "direct" }, t.routeDirect),
            ),
          ),
          h(
            "label",
            { style: { ...S.row, cursor: "pointer" } },
            h(
              "div",
              { style: S.col },
              h("span", { style: S.label }, t.cwdMapTitle),
              h("span", { style: S.desc }, t.cwdMapDesc),
            ),
            h("input", {
              type: "checkbox",
              checked: Boolean(config.dshRemoteCwdMapping),
              onChange: (e) => setConfig({ ...config, dshRemoteCwdMapping: Boolean(e.target.checked) }),
            }),
          ),
          h(
            "div",
            { style: S.row },
            h("span", { style: S.label }, t.permLabel),
            h(
              "select",
              {
                value: config.permissionMode,
                style: S.input,
                onChange: (e) => setConfig({ ...config, permissionMode: e.target.value }),
              },
              h("option", { value: "dsh" }, t.permDsh),
              h("option", { value: "acceptEdits" }, "acceptEdits"),
              h("option", { value: "plan" }, "plan"),
              h("option", { value: "bypassPermissions" }, "bypassPermissions"),
              h("option", { value: "dontAsk" }, "dontAsk"),
              h("option", { value: "auto" }, "auto"),
            ),
          ),
          h(
            "div",
            { style: S.row },
            h("span", { style: S.label }, t.commandLabel),
            h("input", {
              type: "text",
              value: config.command,
              style: S.input,
              onChange: (e) => setConfig({ ...config, command: e.target.value }),
            }),
          ),
          h(
            "div",
            { style: S.row },
            h("span", { style: S.label }, t.maxProcLabel),
            h(NumberField, {
              min: 1,
              max: 64,
              value: config.maxProcesses,
              style: { ...S.input, width: "90px", minWidth: "90px" },
              onCommit: (n) => setConfig((prev) => ({ ...prev, maxProcesses: n })),
            }),
          ),
          h(
            "div",
            { style: S.row },
            h("span", { style: S.label }, t.idleTimeoutLabel),
            h(NumberField, {
              min: 5,
              max: 86_400,
              value: Math.round((config.idleTimeoutMs || 1_800_000) / 1000),
              style: { ...S.input, width: "110px", minWidth: "110px" },
              onCommit: (secs) => setConfig((prev) => ({ ...prev, idleTimeoutMs: secs * 1000 })),
            }),
          ),
          h(
            "div",
            { style: S.row },
            h("span", { style: S.label }, t.processIdleLabel),
            h(NumberField, {
              min: 10,
              max: 86_400,
              value: Math.round((config.processIdleMs || 1_800_000) / 1000),
              style: { ...S.input, width: "110px", minWidth: "110px" },
              onCommit: (secs) => setConfig((prev) => ({ ...prev, processIdleMs: secs * 1000 })),
            }),
          ),
          h(
            "div",
            { style: S.row },
            h(
              "div",
              { style: S.col },
              h("span", { style: S.label }, t.autocompactLabel),
              h("span", { style: S.desc }, t.autocompactDesc),
            ),
            h("input", {
              type: "text",
              placeholder: t.autocompactPh,
              value: config.autocompact || "",
              style: { ...S.input, width: "170px", minWidth: "150px" },
              onChange: (e) => setConfig({ ...config, autocompact: e.target.value }),
            }),
          ),
          h(
            "label",
            { style: { ...S.row, cursor: "pointer" } },
            h("span", { style: S.label }, t.debugLabel),
            h("input", {
              type: "checkbox",
              checked: Boolean(config.debug),
              onChange: (e) => setConfig({ ...config, debug: Boolean(e.target.checked) }),
            }),
          ),
          h(
            "div",
            { style: { display: "flex", justifyContent: "flex-end", paddingTop: "4px" } },
            h(
              "button",
              {
                type: "button",
                style: S.btnPrimary,
                disabled: saving,
                onClick: () => void persist(config),
              },
              saving ? t.saving : t.saveBtn,
            ),
          ),
        ),
      );
    }

    function RemoteClaudeSummary() {
      const t = isZh() ? COPY.zh : COPY.en;
      const [info, setInfo] = useState(null);

      useEffect(() => {
        fetch(`${API_BASE}/settings`)
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            if (d) setInfo(d);
          })
          .catch(() => {});
      }, []);

      if (!info) return null;
      return h(
        "span",
        { style: { fontSize: "12px", opacity: 0.75 } },
        t.summaryText((info.boxes || []).length, Boolean(info.config?.simplifyModels)),
      );
    }

    exports.name = "dsh-remote-claude-client";
    exports.inject = ["slots", "sessions", "modelDirectories"];
    exports.apply = function apply(ctx) {
      if (!ctx?.slots?.inject || !ctx?.slots?.register) {
        return;
      }

      // 1. Settings left sidebar entry: Settings -> Remote Claude
      ctx.slots.inject("settings.section", () => {
        ctx.slots.register(
          {
            name: "settings.section",
            id: "dsh-remote-claude",
            order: 19.5,
            label: "Remote Claude",
            inject: () => ({}),
          },
          RemoteClaudeSettings,
        );
        return null;
      });

      // 2. Settings -> Plugins -> dsh-remote-claude (bundle-level seat)
      ctx.slots.inject("plugins.bundle.config", () =>
        ctx.slots.register(
          {
            name: "plugins.bundle.config",
            key: "dsh-remote-claude",
          },
          (slotProps) =>
            slotProps && slotProps.view === "summary"
              ? h(RemoteClaudeSummary, null)
              : h(RemoteClaudeSettings, null),
        ),
      );

      // 3. Settings -> Plugins -> dsh-remote-claude (row-level seat fallback)
      ctx.slots.inject("plugins.row.config", () =>
        ctx.slots.register(
          {
            name: "plugins.row.config",
            key: "dsh-remote-claude#dsh-remote-claude",
          },
          (slotProps) =>
            slotProps && slotProps.view === "summary"
              ? h(RemoteClaudeSummary, null)
              : h(RemoteClaudeSettings, null),
        ),
      );

      // 4. Conversation composer dock: Claude subscription quota pill (visible ONLY for remote-claude-* models)
      ctx.slots.inject("conversation.composer.dock", () => {
        ctx.slots.register(
          {
            name: "conversation.composer.dock",
            id: "remote-claude-quota",
            order: 12,
          },
          (props) =>
            props && props.sessionId
              ? h(RemoteClaudeQuotaPill, { sessionId: props.sessionId, ctx })
              : null,
        );
        return null;
      });
    };

    return module.exports;
  },
});
