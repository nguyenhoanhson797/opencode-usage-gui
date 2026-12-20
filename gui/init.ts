/**
 * The plugin's GUI part for OpenCode Desktop (Psychoscript, contract 1.22): the package's
 * `./gui-experimental` entry points at `./gui/plugin.toml`, and this window half contributes
 * a Usage tab to a session's side panel, a limits chip at the end of the tab strip (beside
 * the new-tab button), a command that opens the tab, and a page in
 * Settings. All of it reads the plugin's own server part over RPC (`server-rpc` capability);
 * the window never touches the disk or the network.
 *
 * State lives in plain variables here; every mutation ends with `changed.Fire()`, and each
 * render wraps its tree in `view.Memo` keyed by that signal's version (plus prefs, session
 * and locale), so an unchanged frame costs no script call.
 */
import plugin from "@opencode/plugin";
import ui from "@opencode/ui";
import type {
  QuotaAccount,
  QuotaAccountLimits,
  QuotaAccounts,
  QuotaReport,
  UsageRange,
  UsageReport,
} from "../src/types.js";
import { formatCost, formatCount, formatDay, formatTokens, formatUntil } from "./format.js";

const RPC_ID = "opencode-usage.rpc";
const CLOCK_MS = 5 * 60_000;
const SHARE_ROWS = 3;

const RANGES: readonly UsageRange[] = ["today", "7d", "30d", "month", "all"];
const WINDOW_KEYS = ["rolling", "weekly", "monthly"] as const;
type WindowKey = (typeof WINDOW_KEYS)[number];

const GREEN = ui.hex("#17a34a");
const WARN = ui.hex("#d97706");
const FULL = ui.hex("#dc2626");

type Prefs = {
  panel: boolean;
  entry: boolean;
  /** Which plan window the chip shows; normalized before use. */
  entryWindow: string;
  /** Kept as a string so an older stored range is normalized instead of rejecting the store. */
  range: string;
  /** The picked Go account (a credential id); empty means the active one. */
  account: string;
};

const DEFAULT_PREFS: Prefs = {
  panel: true,
  entry: true,
  entryWindow: "rolling",
  range: "7d",
  account: "",
};

export default plugin.defineWindow((ctx) => {
  const { I18n, Server, Sessions, Layout, Store, Toast, System } = ctx.services;
  const t = (key: string, args?: Record<string, unknown>) => I18n.T(key, args);

  const prefs = Store.Value<Prefs>("prefs", { ...DEFAULT_PREFS });
  const changed = ctx.CreateSignal();

  const getPrefs = (): Prefs => prefs.Get();
  const setPrefs = (patch: Partial<Prefs>) => {
    const next = { ...prefs.Get(), ...patch };
    if (JSON.stringify(next) !== JSON.stringify(prefs.Get())) prefs.Set(next);
  };
  const rangeOf = (value: string): UsageRange =>
    (RANGES as readonly string[]).includes(value) ? (value as UsageRange) : "7d";
  const windowOf = (value: string): WindowKey =>
    (WINDOW_KEYS as readonly string[]).includes(value) ? (value as WindowKey) : "rolling";

  /* ---------------- data ---------------- */

  const state = {
    directory: "",
    accountsLoading: false,
    accounts: undefined as QuotaAccounts | undefined,
    selected: getPrefs().account || "",
    limits: undefined as QuotaReport | undefined,
    limitsLoading: false,
    usage: undefined as UsageReport | undefined,
    usageLoading: false,
    usageError: undefined as string | undefined,
    range: rangeOf(getPrefs().range),
    hoverIndex: undefined as number | undefined,
    entries: undefined as QuotaAccountLimits[] | undefined,
    entriesLoading: false,
    entriesLoadedAt: 0,
    entriesDirectory: "",
  };

  let accountsSeq = 0;
  let limitsSeq = 0;
  let usageSeq = 0;
  let entriesSeq = 0;

  async function rpc<T>(method: string, input: unknown, directory?: string): Promise<T> {
    const res = await Server.RpcAsync(RPC_ID, method, input, {
      ...(directory ? { directory } : {}),
      timeout: 60,
    });
    if (!res.ok) throw new Error(res.error ?? `RPC ${method} failed`);
    // The RPC route wraps the handler output as `{ output: ... }`; unwrap it here so
    // callers see the method output directly, as the old Electron RPC client did.
    const body = res.json as { output?: T } | T | undefined;
    return (body !== null && typeof body === "object" && "output" in body ? body.output : body) as T;
  }

  function pickedAccount(): string | undefined {
    return (state.selected || getPrefs().account || undefined) ?? undefined;
  }

  function resolveSelected(report: QuotaAccounts) {
    const list = report.accounts;
    if (list.length === 0) return;
    const has = (id: string | undefined) => !!id && list.some((a) => a.id === id);
    const stored = getPrefs().account;
    const next =
      (has(stored) ? stored : undefined) ??
      (has(state.selected) ? state.selected : undefined) ??
      (has(report.defaultID) ? report.defaultID : undefined) ??
      list[0].id;
    if (next !== state.selected) state.selected = next;
    // Rewrite a stale stored pick so the chip reads the same account.
    if (next !== stored) setPrefs({ account: next });
  }

  async function loadAccounts(): Promise<void> {
    const mine = ++accountsSeq;
    state.accountsLoading = true;
    changed.Fire();
    try {
      const out = await rpc<{ accounts: QuotaAccounts }>("accounts", {}, state.directory || undefined);
      if (mine !== accountsSeq) return;
      state.accounts = out.accounts;
      resolveSelected(out.accounts);
    } catch {
      if (mine === accountsSeq) state.accounts = state.accounts ?? { accounts: [] };
    } finally {
      if (mine === accountsSeq) {
        state.accountsLoading = false;
        changed.Fire();
      }
    }
  }

  async function loadLimits(refresh = false): Promise<void> {
    const mine = ++limitsSeq;
    state.limitsLoading = true;
    changed.Fire();
    try {
      const accountID = pickedAccount();
      const out = await rpc<{ limits: QuotaReport }>(
        "limits",
        { ...(refresh ? { refresh: true } : {}), ...(accountID ? { accountID } : {}) },
        state.directory || undefined,
      );
      if (mine === limitsSeq) state.limits = out.limits;
    } catch (failure) {
      if (mine === limitsSeq) {
        state.limits = { state: "error", message: failure instanceof Error ? failure.message : String(failure) };
      }
    } finally {
      if (mine === limitsSeq) {
        state.limitsLoading = false;
        changed.Fire();
      }
    }
  }

  async function loadUsage(): Promise<void> {
    const mine = ++usageSeq;
    state.usageLoading = true;
    state.usageError = undefined;
    changed.Fire();
    try {
      const accountID = pickedAccount();
      const out = await rpc<{ report: UsageReport }>(
        "usage",
        { range: state.range, ...(accountID ? { accountID } : {}) },
        state.directory || undefined,
      );
      if (mine !== usageSeq) return;
      state.usage = out.report;
      if (out.report.state === "error") state.usageError = out.report.message;
    } catch (failure) {
      if (mine === usageSeq) {
        state.usageError = failure instanceof Error ? failure.message : String(failure);
      }
    } finally {
      if (mine === usageSeq) {
        state.usageLoading = false;
        changed.Fire();
      }
    }
  }

  async function loadEntries(directory?: string): Promise<void> {
    const mine = ++entriesSeq;
    state.entriesLoading = true;
    changed.Fire();
    try {
      const out = await rpc<{ entries: QuotaAccountLimits[] }>("limitsAll", {}, directory);
      if (mine === entriesSeq) {
        state.entries = out.entries;
        state.entriesLoadedAt = System.Now();
      }
    } catch {
      if (mine === entriesSeq) state.entries = undefined;
    } finally {
      if (mine === entriesSeq) {
        state.entriesLoading = false;
        changed.Fire();
      }
    }
  }

  async function reloadAll(): Promise<void> {
    await loadAccounts();
    await loadLimits();
    void loadUsage();
  }

  /** Panel data follows the session it renders for; a new directory resets and reloads. */
  function ensureDirectory(directory: string) {
    if (!directory || state.directory === directory) return;
    state.directory = directory;
    state.hoverIndex = undefined;
    void reloadAll();
  }

  function ensureEntriesDirectory(directory: string | undefined) {
    if (!directory) return;
    if (state.entriesDirectory === directory && state.entries) return;
    state.entriesDirectory = directory;
    void loadEntries(directory);
  }

  function changeAccount(id: string) {
    if (!id || id === state.selected) return;
    state.selected = id;
    setPrefs({ account: id });
    void loadLimits(true);
    void loadUsage();
    changed.Fire();
  }

  /* ---------------- shared bits ---------------- */

  const openPanel = (sessionId?: string) => {
    const id = sessionId ?? Sessions.Routed()?.id;
    if (!id) {
      Toast.Show({ title: t("toast.noSession") });
      return;
    }
    Layout.OpenPanel("usage", { sessionId: id, mode: "select" });
  };

  function accountLabel(account: QuotaAccount): string {
    const methods = account.methods?.length ? account.methods : [account.method];
    const kind = methods
      .map((m) => t(m === "console" ? "limits.account.console" : "limits.account.key"))
      .join(" + ");
    return `${account.label} · ${kind}`;
  }

  const cardTitle = (title: string, subtitle: string) =>
    ui.col({ w: "full", gap: 2 }, [
      ui.text(title, { size: 14, weight: "semibold" }),
      ui.text(subtitle, { size: 12, color: "text-muted" }),
    ]);

  function card(title: string, subtitle: string, children: UiNode[], fullHeight = false) {
    return ui.frame(
      {
        w: "full",
        // In the 50/50 row both cards take the row's height; stacked they size to content.
        ...(fullHeight ? { h: "full" as const } : {}),
        grow: 1,
        shrink: true,
        minW: 0,
        px: 12,
        py: 10,
        gap: 9,
        radius: 10,
        fill: "surface-1",
        border: "border-base",
        borderWidth: 0.5,
      },
      [cardTitle(title, subtitle), ...children],
    );
  }

  function row(label: string, value: string, big = false) {
    return ui.row({ w: "full", align: "start", gap: 10 }, [
      ui.text(label, { color: "text-muted", grow: 1, shrink: true, minW: 0 }),
      ui.text(value, { weight: "semibold", tabular: true, size: big ? 18 : 13 }),
    ]);
  }

  /* ---------------- panel ---------------- */

  function limitsMessage(): string {
    const report = state.limits;
    if (!report || state.limitsLoading) return t("limits.loading");
    switch (report.state) {
      case "not-connected":
        return t("limits.notConnected");
      case "not-subscribed":
        return t("limits.notSubscribed");
      case "error":
        return t("limits.error", { message: report.message ?? "" });
      default:
        return t("limits.unavailable");
    }
  }

  function limitsCard() {
    const children: UiNode[] = [];
    const accounts = state.accounts?.accounts ?? [];
    if (state.accountsLoading && !state.accounts) {
      children.push(
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.text(t("limits.account"), { color: "text-muted", size: 11 }),
          ui.loader({ size: 12 }),
          ui.text(t("limits.account.loading"), { color: "text-muted", size: 12 }),
        ]),
      );
    } else if (accounts.length > 1) {
      children.push(
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.text(t("limits.account"), { color: "text-muted", size: 11, shrink: true }),
          ui.select({
            grow: 1,
            shrink: true,
            minW: 0,
            label: t("limits.account"),
            help: t("limits.account.hint"),
            value: state.selected,
            options: accounts.map((a) => ({ value: a.id, label: accountLabel(a) })),
            onChange: (ev) => {
              if (ev.value) changeAccount(ev.value);
            },
          }),
          ...(state.accountsLoading ? [ui.loader({ size: 12 })] : []),
        ]),
      );
    }

    const limits = state.limits?.limits;
    if (limits) {
      const now = System.Now();
      for (const win of limits.windows) {
        const percent = Math.round(win.usedPercent);
        const until = formatUntil(win.resetsAt, now);
        children.push(
          ui.col({ w: "full", gap: 5 }, [
            ui.row({ w: "full", align: "start" }, [
              ui.text(t(`limits.${win.key}`), { color: "text-muted", grow: 1, shrink: true, minW: 0 }),
              ui.text(`${percent}%`, { weight: "semibold", tabular: true }),
            ]),
            ui.progressBar({
              value: percent,
              max: 100,
              height: 4,
              tone: percent >= 100 ? "danger" : percent >= 75 ? "warning" : "success",
            }),
            ui.row({ w: "full", align: "start" }, [
              ui.text(
                until === "now" ? t("limits.resetsNow") : t("limits.resets", { when: until }),
                { color: "text-muted", size: 11, grow: 1, shrink: true, minW: 0 },
              ),
              ui.text(t("limits.left", { percent: String(Math.max(0, 100 - percent)) }), {
                color: "text-muted",
                size: 11,
                tabular: true,
              }),
            ]),
          ]),
        );
      }
      if (limits.planEndsAt) {
        children.push(
          ui.text(t("limits.planEnds", { when: formatUntil(limits.planEndsAt, now) }), {
            color: "text-muted",
            size: 12,
          }),
        );
      }
    } else {
      children.push(ui.text(limitsMessage(), { color: "text-muted", size: 12 }));
    }

    return card(t("card.limits"), t("card.limits.sub"), children);
  }

  function chartNode() {
    const days = state.usage?.days ?? [];
    if (days.length === 0) return null;
    const totals = state.usage?.totals;
    const hovered =
      state.hoverIndex === undefined ? undefined : days[Math.min(days.length - 1, Math.max(0, state.hoverIndex))];
    const axisDates =
      days.length <= 1
        ? days.map((d) => d.date)
        : days.length === 2
          ? [days[0].date, days[1].date]
          : [days[0].date, days[Math.floor((days.length - 1) / 2)].date, days[days.length - 1].date];
    const detail = hovered
      ? `${formatDay(I18n, hovered.date)} · ${t("total.tokens")} ${formatTokens(hovered.tokens)} · ${t("total.requests")} ${formatCount(I18n, hovered.requests)} · ${t("total.cost")} ${formatCost(I18n, hovered.costMicroCents)}`
      : "";
    const dayCount = Math.max(1, days.length);
    const average = t("chart.average", {
      tokens: formatTokens((totals?.tokens ?? 0) / dayCount),
    });

    // Drawn on ui.canvas (not ui.chart) so the value axis uses our compact labels
    // ("1.5B", "500M") and there is no default series legend.
    const W = 600;
    const H = 150;
    const TOP = 10;
    const BOTTOM = 6;
    const max = Math.max(1, ...days.map((d) => d.tokens));
    const yFor = (v: number) => TOP + (1 - v / max) * (H - TOP - BOTTOM);
    const points = days.map((d, i) => ({
      x: days.length === 1 ? W / 2 : (i / (days.length - 1)) * W,
      y: yFor(d.tokens),
    }));
    const gridY = [yFor(max), yFor(max / 2), yFor(0)];
    const shapes: CanvasOp[] = [
      ...gridY.map(
        (y): CanvasOp => ({
          kind: "line",
          from: [0, y],
          to: [W, y],
          color: "border-base",
          width: 1,
          dash: [6, 8],
        }),
      ),
    ];
    if (points.length > 1) {
      shapes.push({
        kind: "polygon",
        points: [...points.map((p) => [p.x, p.y]), [W, H], [0, H]],
        fill: ui.hex("#17a34a2e"),
      });
      shapes.push({
        kind: "polyline",
        points: points.map((p) => [p.x, p.y]),
        color: GREEN,
        width: 2,
        cap: "round",
        join: "round",
      });
    }
    const activeIndex =
      state.hoverIndex === undefined
        ? points.length - 1
        : Math.min(points.length - 1, Math.max(0, state.hoverIndex));
    const active = points[activeIndex];
    if (active) {
      if (hovered) {
        shapes.push({
          kind: "line",
          from: [active.x, 0],
          to: [active.x, H],
          color: "text-muted",
          width: 1,
        });
      }
      shapes.push({ kind: "circle", center: [active.x, active.y], radius: 4.5, fill: GREEN });
    }

    const axisLabel = (value: string) =>
      ui.text(value, { size: 11, color: "text-muted", tabular: true, textAlign: "end" });

    return ui.col({ w: "full", gap: 6 }, [
      ui.row({ w: "full", gap: 8, align: "start" }, [
        ui.col({ h: H, pt: 3, pb: 3, justify: "between", shrink: false }, [
          axisLabel(formatTokens(max)),
          axisLabel(formatTokens(max / 2)),
          axisLabel("0"),
        ]),
        ui.canvas({
          grow: 1,
          shrink: true,
          minW: 0,
          h: H,
          viewBox: [0, 0, W, H],
          shapes,
          onPointerMove: (ev) => {
            if (ev.nx === undefined) return;
            const next =
              days.length === 1 ? 0 : Math.round(ev.nx * (days.length - 1));
            if (next !== state.hoverIndex) {
              state.hoverIndex = Math.min(days.length - 1, Math.max(0, next));
              changed.Fire();
            }
          },
          onHover: (ev) => {
            if (!ev.entered && state.hoverIndex !== undefined) {
              state.hoverIndex = undefined;
              changed.Fire();
            }
          },
        }),
      ]),
      ui.row({ w: "full", justify: "between" }, [
        ...axisDates.map((date, i) =>
          ui.text(formatDay(I18n, date), {
            size: 11,
            color: i === axisDates.length - 1 ? "status-success" : "text-muted",
            tabular: true,
          }),
        ),
      ]),
      ui.row({ w: "full", align: "center", gap: 8 }, [
        ui.text(hovered ? detail : average, {
          size: 12,
          color: "text-muted",
          grow: 1,
          shrink: true,
          minW: 0,
          truncate: true,
        }),
        ui.box({ w: 8, h: 3, fill: GREEN }),
        ui.text(t("chart.usage"), { size: 12, color: "text-muted" }),
      ]),
    ]);
  }

  function panelBody(props: PanelProps) {
    const children: UiNode[] = [
      ui.row({ w: "full", align: "center", gap: 8 }, [
        ui.segmented({
          key: "range",
          label: t("panel.title"),
          items: RANGES.map((r) => ({ id: r, label: t(`range.${r}`) })),
          value: state.range,
          onChange: (ev) => {
            const next = ev.value as UsageRange | undefined;
            if (next && next !== state.range) {
              state.range = next;
              state.hoverIndex = undefined;
              void loadUsage();
              changed.Fire();
            }
          },
        }),
        ui.spacer({ grow: 1 }),
        ui.iconButton({
          icon: "refresh",
          label: t("panel.refresh"),
          onPress: () => {
            void reloadAll();
          },
        }),
      ]),
      limitsCard(),
    ];

    const report = state.usage;
    const message = state.usageError
      ? t("panel.error", { message: state.usageError })
      : report && report.state !== "ok"
        ? report.state === "not-connected"
          ? t("usage.notConnected")
          : report.state === "not-subscribed"
            ? t("limits.notSubscribed")
            : t("panel.error", { message: report.message ?? "" })
        : undefined;
    const isError = !!state.usageError || report?.state === "error";

    if (message) {
      children.push(
        ui.text(message, {
          size: 12,
          color: isError ? "status-danger" : "text-muted",
          wrap: true,
        }),
      );
    }

    const totals = report?.totals;
    if (totals) {
      const chart = chartNode();
      if (chart) children.push(chart);
      if (totals.tokens === 0) children.push(ui.text(t("panel.empty"), { color: "text-muted" }));

      const models = (report?.models ?? []).slice(0, SHARE_ROWS);
      const modelRequests = (report?.models ?? []).reduce((sum, m) => sum + m.requests, 0);
      const share = (part: number) => (modelRequests > 0 ? (part / modelRequests) * 100 : 0);
      const shareText = (p: number) => (p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`);

      const sideBySide = props.width >= 480;
      const totalsCard = card(
        t("card.totals"),
        t("card.totals.sub"),
        [
          row(t("total.tokens"), formatTokens(totals.tokens), true),
          row(t("total.requests"), formatCount(I18n, totals.requests)),
          row(t("total.cost"), formatCost(I18n, totals.costMicroCents)),
        ],
        sideBySide,
      );
      const modelsCard = card(
        t("card.models"),
        t("card.models.sub"),
        [
          ...models.map((m) =>
            ui.col({ w: "full", gap: 4 }, [
              ui.row({ w: "full", align: "start", gap: 6 }, [
                ui.text(m.modelID || m.providerID, { grow: 1, shrink: true, minW: 0, truncate: true }),
                ...(m.providerID
                  ? [ui.text(m.providerID, { color: "text-muted", size: 11, shrink: true })]
                  : []),
                ui.text(shareText(share(m.requests)), { weight: "semibold", tabular: true }),
              ]),
              ui.progressBar({ value: Math.max(1, share(m.requests)), max: 100, height: 3, tone: "success" }),
            ]),
          ),
          ui.divider({}),
          row(t("row.models"), formatCount(I18n, report?.models?.length ?? 0)),
          row(t("total.requests"), formatCount(I18n, modelRequests)),
        ],
        sideBySide,
      );

      children.push(
        sideBySide
          ? ui.row({ w: "full", gap: 10, align: "stretch" }, [totalsCard, modelsCard])
          : ui.col({ w: "full", gap: 10 }, [totalsCard, modelsCard]),
      );
      children.push(ui.text(t("panel.source"), { color: "text-muted", size: 12, wrap: true }));
    } else if (!message) {
      children.push(
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.loader({ size: 12 }),
          ui.text(t("panel.loading"), { color: "text-muted" }),
        ]),
      );
    }

    return ui.col({
      w: "full",
      h: "full",
      pad: 12,
      gap: 12,
      fill: "bg-base",
      scrollY: true,
    }, children);
  }

  /* ---------------- chip ---------------- */

  function preferredEntry(): QuotaAccountLimits | undefined {
    const entries = state.entries;
    if (!entries?.length) return undefined;
    const id = state.selected || getPrefs().account;
    if (id) {
      const picked = entries.find((e) => e.account.id === id);
      if (picked) return picked;
    }
    return (
      entries.find((e) => e.account.method === "console" && e.account.active) ??
      entries.find((e) => e.account.method === "key" && e.account.active) ??
      entries[0]
    );
  }

  function chipTooltip() {
    if (!state.entries) {
      return ui.row({ align: "center", gap: 8 }, [
        ...(state.entriesLoading ? [ui.loader({ size: 12 })] : []),
        ui.text(t(state.entriesLoading ? "limits.loading" : "limits.unavailable"), {
          color: "text-muted",
          size: 12,
        }),
      ]);
    }
    const accounts = state.entries.filter((e) => e.report.state === "ok" && e.report.limits);
    if (accounts.length === 0) {
      return ui.text(t("entry.noAccounts"), { color: "text-muted", size: 12 });
    }
    const selectedId = preferredEntry()?.account.id;
    const pct = (entry: QuotaAccountLimits, key: WindowKey): UiNode => {
      const win = entry.report.limits?.windows.find((w) => w.key === key);
      const p = win?.usedPercent;
      return ui.text(p === undefined ? "—" : `${Math.round(p)}%`, {
        w: 40,
        textAlign: "end",
        tabular: true,
        size: 12,
        color: p === undefined ? "text-muted" : p >= 100 ? FULL : p >= 75 ? WARN : undefined,
      });
    };
    return ui.col({ gap: 6, minW: 210 }, [
      ui.text(t("entry.accounts"), { color: "text-muted", size: 11 }),
      ui.row({ gap: 12, align: "center" }, [
        ui.text(t("limits.account"), { color: "text-muted", size: 11, grow: 1, shrink: true, minW: 0 }),
        ...WINDOW_KEYS.map((k) =>
          ui.text(t(`entry.short.${k}`), { w: 40, textAlign: "end", color: "text-muted", size: 11 }),
        ),
      ]),
      ...accounts.map((entry) =>
        ui.row({ gap: 12, align: "center" }, [
          ui.text(entry.account.label, {
            grow: 1,
            shrink: true,
            minW: 0,
            truncate: true,
            size: 12,
            weight: entry.account.id === selectedId ? "semibold" : "regular",
          }),
          pct(entry, "rolling"),
          pct(entry, "weekly"),
          pct(entry, "monthly"),
        ]),
      ),
    ]);
  }

  function chipNode(view: View, props: SlotPropsMap["session.panel.end"]) {
    ensureEntriesDirectory(props?.directory);
    const p = getPrefs();
    if (!p.panel || !p.entry) return null;
    const win = windowOf(p.entryWindow);
    const entry = preferredEntry();
    const limit = entry?.report.limits?.windows.find((w) => w.key === win);
    const percent = limit?.usedPercent;
    const label = limit
      ? t("entry.title", {
          window: t(`limits.${limit.key}`),
          percent: String(Math.round(limit.usedPercent)),
        })
      : t("entry.unavailable");
    const warm = () => {
      if (!state.entriesLoading && System.Now() - state.entriesLoadedAt >= 60_000) {
        void loadEntries(props?.directory);
      }
    };
    const trigger = ui.row(
      {
        key: "usage-chip",
        role: "button",
        label,
        h: 22,
        px: 7,
        gap: 6,
        radius: 6,
        align: "center",
        hover: "surface-hover",
        onHover: (ev) => {
          if (ev.entered) warm();
        },
        onPress: () => openPanel(props?.sessionId),
      },
      [
        ui.text(t(`entry.short.${win}`), { color: "text-muted", size: 11 }),
        state.entriesLoading && percent === undefined
          ? ui.loader({ size: 10 })
          : ui.progressCircle({
              percentage: percent ?? 0,
              size: 14,
              strokeWidth: 2.2,
              progress: percent === undefined ? GREEN : percent >= 100 ? FULL : percent >= 75 ? WARN : GREEN,
            }),
      ],
    );
    return ui.tooltip({ side: "top" }, [trigger, chipTooltip()]);
  }

  /* ---------------- settings ---------------- */

  function settingsBody() {
    const p = getPrefs();
    const win = windowOf(p.entryWindow);
    const range = rangeOf(p.range);
    return ui.col({ w: "full", pad: 16, gap: 20 }, [
      ui.col({ w: "full", gap: 4 }, [
        ui.text(t("settings.title"), { size: 20, weight: "semibold" }),
        ui.text(t("settings.description"), { color: "text-muted", wrap: true }),
      ]),
      ui.settingsList({ title: t("settings.section.surfaces") }, [
        ui.settingsRow(
          { id: "panel", title: t("settings.panel"), description: t("settings.panel.description") },
          ui.switch({
            label: t("settings.panel"),
            checked: p.panel,
            onChange: (ev) => setPrefs({ panel: ev.checked ?? !p.panel }),
          }),
        ),
        ui.settingsRow(
          { id: "entry", title: t("settings.entry"), description: t("settings.entry.description") },
          ui.switch({
            label: t("settings.entry"),
            checked: p.entry,
            disabled: !p.panel,
            onChange: (ev) => setPrefs({ entry: ev.checked ?? !p.entry }),
          }),
        ),
        ui.settingsRow(
          {
            id: "entryWindow",
            title: t("settings.entryWindow"),
            description: t("settings.entryWindow.description"),
          },
          ui.select({
            label: t("settings.entryWindow"),
            value: win,
            disabled: !p.panel || !p.entry,
            options: WINDOW_KEYS.map((w) => ({ value: w, label: t(`limits.${w}`) })),
            onChange: (ev) => {
              if (ev.value) setPrefs({ entryWindow: ev.value });
            },
          }),
        ),
      ]),
      ui.settingsList({ title: t("settings.section.defaults") }, [
        ui.settingsRow(
          { id: "range", title: t("settings.range"), description: t("settings.range.description") },
          ui.select({
            label: t("settings.range"),
            value: range,
            options: RANGES.map((r) => ({ value: r, label: t(`range.${r}`) })),
            onChange: (ev) => {
              if (ev.value) setPrefs({ range: ev.value });
            },
          }),
        ),
      ]),
      ui.settingsList({ title: t("settings.section.data") }, [
        ui.settingsRow({
          id: "source",
          title: t("settings.source"),
          description: t("settings.source.description"),
        }),
        ui.settingsRow({
          id: "privacy",
          title: t("settings.privacy"),
          description: t("settings.privacy.description"),
        }),
      ]),
    ]);
  }

  /* ---------------- contributions ---------------- */

  const handles: Contribution[] = [];
  function register() {
    for (const h of handles) h.Withdraw();
    handles.length = 0;

    handles.push(
      ctx.AddCommand({
        id: "usage",
        title: t("command.open"),
        description: t("command.open.description"),
        keywords: "usage tokens spend context limits quota",
        featured: true,
        slash: { name: "usage" },
        enabled: () => getPrefs().panel,
        run: () => openPanel(),
      }),
    );

    handles.push(
      ctx.AddPanel({
        id: "usage",
        title: t("panel.title"),
        icon: "status",
        width: 360,
        mobile: {
          title: t("panel.title"),
          order: 40,
          kind: "menu",
          icon: "status",
        },
        enabled: () => getPrefs().panel,
        tabTitle: () => t("panel.title"),
        render: (view, props) => {
          ensureDirectory(props.directory);
          const minute = Math.floor(System.Now() / 60_000);
          const version = [
            changed.Version(),
            prefs.Version(),
            props.sessionId,
            props.directory,
            `${props.width}`,
            I18n.Locale().id,
            view.dark ? "dark" : "light",
            minute,
          ].join(":");
          return view.Memo("usage-panel", version, () => panelBody(props));
        },
      }),
    );

    // No session.panel menu item: the panel itself is offered in the + menu and the
    // New tab view as a launcher, so a separate item would list "Usage" twice.

    handles.push(
      ctx.AddSlot({
        id: "chip",
        at: "session.panel.end",
        order: 10,
        render: (view, props) => {
          const version = [
            changed.Version(),
            prefs.Version(),
            props?.sessionId ?? "",
            I18n.Locale().id,
          ].join(":");
          return view.Memo("usage-chip-slot", version, () => chipNode(view, props));
        },
      }),
    );

    handles.push(
      ctx.AddSettingsPage({
        id: "usage",
        icon: "status",
        title: t("settings.title"),
        description: t("settings.description"),
        entries: [
          { id: "panel", title: t("settings.panel") },
          { id: "entry", title: t("settings.entry") },
          { id: "entryWindow", title: t("settings.entryWindow") },
          { id: "range", title: t("settings.range") },
          { id: "source", title: t("settings.source") },
        ],
        render: (view) => {
          const version = [prefs.Version(), I18n.Locale().id, view.dark ? "dark" : "light"].join(":");
          return view.Memo("usage-settings", version, () => settingsBody());
        },
      }),
    );
  }

  register();

  I18n.Changed.Connect(() => {
    register();
    changed.Fire();
  });

  prefs.Changed.Connect((next) => {
    if (next.account && next.account !== state.selected) {
      state.selected = next.account;
      void loadLimits();
      void loadUsage();
    }
    changed.Fire();
  });

  Sessions.RoutedChanged.Connect(() => changed.Fire());
  Server.Connected.Connect(() => {
    void reloadAll();
    void loadEntries(state.entriesDirectory || undefined);
  });

  // One-minute ticker: fires the countdown texts and, every fifth tick, refreshes data
  // (the server answer is cached for a minute, so this never asks twice in a row).
  let tickHandle: TaskHandle | undefined;
  let tickCount = 0;
  const scheduleTick = () => {
    tickHandle = task.delay(60, async () => {
      tickCount += 1;
      changed.Fire();
      if (tickCount % 5 === 0) {
        void loadAccounts();
        void loadLimits();
        void loadUsage();
        void loadEntries(state.entriesDirectory || undefined);
      }
      scheduleTick();
    });
  };
  scheduleTick();

  ctx.Disposing.Connect(() => {
    tickHandle?.cancel();
  });
});
