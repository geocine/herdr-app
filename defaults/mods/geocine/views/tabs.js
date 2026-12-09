// The Geocine tab bar, in Herdr's own look (the `sheet-tabs` mod's): the active tab joins the
// sheet below it, then the side panel's buttons (Files, Changes, Graph, whichever the layout's
// "panel-body" stack has and Settings leaves on). Full mode is the panel header's button. The
// open panel, and full mode, are remembered per space.
//
// Keys (keys.json, "geocine.<command>"): sidebar (Ctrl+Shift+B; Ctrl+B outside terminals), full (Ctrl+Shift+Enter: the panel
// grown over the terminals, or back), changes (Ctrl+Shift+D), graph (Ctrl+Shift+G), goto
// (Ctrl+Shift+R: the Files view's search), open (a file or change from the command
// palette, in full mode: shared "geocine.open"). A view's key opens it, in full
// mode when that is on; pressed again on the view shown, it closes the panel.
import { View, div, svg, image } from "gpui-kit";
import { Button, h_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, setShared, layout, settings, nextCommand } from "herdr";
import { ui } from "../lib/ui.js";
import { find, expanded, expand, collapse, toggleFull } from "../lib/nav.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded as wide, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "../lib/sidebar.js";

const PANELS = [
  { id: "files", label: "Files", icon: ui("files"), key: "Ctrl+Shift+R", width: 64 },
  { id: "changes", label: "Changes", icon: ui("changes"), key: "Ctrl+Shift+D", width: 86 },
  { id: "graph", label: "Graph", icon: ui("git-graph"), key: "Ctrl+Shift+G", width: 72 },
];
const TAB_HEIGHT = 35;

// As sheet-tabs: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live title; a name
// the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// Black or white text, whichever reads better on a program's background.
function inkOn(hex) {
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map(i => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map(i => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    // Per space: the panel shown (or null) and whether it is grown (full mode). Older
    // records are the panel's name alone.
    this.panels = {};
    try {
      for (const [k, v] of Object.entries(JSON.parse(localStorage.getItem("tabs.panels") ?? "{}"))) this.panels[k] = typeof v === "object" && v ? v : { panel: v ?? null, full: false };
    } catch {}
    // Key commands for the geocine mod ("geocine.<command>" in keys.json) land here.
    cx?.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "sidebar") toggleSidebar();
        else if (c === "full") toggleFull();
        // A file or change picked in the command palette: full mode on its view; the view's copy
        // opens it (main.js reads "geocine.open").
        else if (c === "open") { const want = shared("geocine.open"); if (want?.view) expand(want.view); }
        else if (c === "changes" || c === "graph") this.showView(c);
        // goto: the Files copy on screen answers it. Not on screen, Files shows, and once its
        // copy is there (a frame later) goto goes again, for it (this copy lets that one by).
        else if (c === "goto") {
          if (this.resent) this.resent = false;
          else if (this.showView("files", { keep: true })) { await cx.sleep(80); this.resent = true; run("geocine.goto"); }
        }
        cx.notify();
      }
    });
  }

  // A view's key: shows it (grown when full mode is on); on the view shown, closes the panel,
  // unless keep. Returns whether it showed the view just now.
  showView(view, { keep = false } = {}) {
    const l = layout(), panel = find(l, "panel"), body = find(l, "panel-body");
    if (!body?.children?.some(c => c.id === view)) return false;
    const open = panel && !panel.hidden ? body.active : null;
    if (open === view) { if (!keep) collapse(false); return false; }
    run("layout.select", { stack: "panel-body", child: view });
    run("layout.show", { id: "panel" });
    return true;
  }

  // The side panel and full mode are remembered per space: switching shows that space's
  // choice (closed if it never had one), and opening, closing or growing it records it.
  syncPanel(space, root, panel, body, enabled) {
    if (!space || !panel) return;
    const now = { panel: panel.hidden ? null : body?.active ?? null, full: expanded(root) };
    const same = (a, b) => (a?.panel ?? null) === b.panel && Boolean(a?.full) === b.full;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, shown = enabled.includes(stored?.panel) ? stored.panel : null;
        const want = { panel: shown, full: Boolean(shown && stored?.full) };
        if (!same(want, now)) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want.full) expand(want.panel);
          else {
            collapse(Boolean(want.panel));
            if (want.panel) { run("layout.select", { stack: "panel-body", child: want.panel }); run("layout.show", { id: "panel" }); }
          }
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (!same(this.pending.want, now) && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (same(this.panels[space.id], now)) return;
    this.panels[space.id] = now;
    try { localStorage.setItem("tabs.panels", JSON.stringify(this.panels)); } catch {}
  }

  // Settings > Look's Sidebar button switched between rail and hide: the sidebar follows.
  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;
    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    if (mode === "hide" && !wide(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(wide(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (wide(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  // One tab per wheel notch; a touchpad swipe a tab per 60 px, at most one every 100 ms.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const allPanes = panes();
    const root = layout(), sidebar = find(root, SIDEBAR.id), w = window();
    const grown = expanded(root);
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    // With the sidebar gone the sheet would touch the window's edge: the same margin as on the right.
    const leftMargin = find(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }

    const panel = find(root, "panel"), body = find(root, "panel-body");
    // The panels this layout has, minus the ones turned off in Settings → Look.
    const offered = new Set((body?.children ?? []).map(c => c.id));
    // A panel Settings never offered (Graph, for a list picked before it existed) shows.
    const picked = shared("workspace.panels"), known = shared("workspace.panels.known") ?? ["files", "changes"];
    const enabled = PANELS.filter(p => offered.has(p.id) && (!Array.isArray(picked) || picked.includes(p.id) || !known.includes(p.id)));
    this.syncPanel(space, root, panel, body, enabled.map(p => p.id));
    const open = panel && !panel.hidden ? body?.active : null;

    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    const tabRoom = rowWidth - left - right - restore - captionWidth - 28;
    // Keep room for the active tab before giving any of it to the panels.
    const panelWidths = enabled.reduce((sum, p) => sum + p.width, 0);
    const iconWidths = enabled.length * 32;
    const panelLabels = tabRoom >= 110 + panelWidths;
    const panelIcons = panelLabels || tabRoom >= 110 + iconWidths;
    const tabWidth = tabRoom - (panelLabels ? panelWidths : panelIcons ? iconWidths : 0);
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, icon, label, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, el => el.bg(t.raised)).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(action).child(icon);
    // A full-screen program that paints its own background fills the sheet under the active
    // tab: the tab takes that color too, so it still reads as part of the sheet.
    const onSheet = grown ? [] : allPanes.filter(p => p.tab === selected);
    const sheetColor = (onSheet.find(p => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const foot = side => svg(`mods/sheet-tabs/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);
    const item = (c, i) => {
      const lead = allPanes.find(p => p.tab === c.id && p.program?.agent) ?? allPanes.find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      // In full mode the panel fills the sheet: no tab looks joined to it.
      const on = c.active && !grown;
      const programSheet = on && sheetColor;
      const ink = on ? sheetInk ?? t.foreground : t.muted;
      const squeeze = on && narrowTab;
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(on, el => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), tab => tab.max_w(Math.max(0, tabWidth - (compact ? 0 : 18)))))
        // Hovered, a tab names itself and its terminal's address (t54).
        .tooltip(lead?.terminal ? `${name} · ${lead.terminal}` : name)
        .when(!programSheet, el => el.hover(s => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = c.id; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from && from !== c.id && shown.some(tab => tab.id === from)) run("tab.move", { id: from, index: i + 1 });
          // In full mode a tab brings the terminals back, showing it.
          else { if (grown) collapse(); run("tab.select", { id: c.id }); }
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(on ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active && !squeeze, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(on && !compact, el => el.px(9))
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .child(tab)
        .when(on && !compact, el => el.child(foot("left").left(0)))
        .when(on && !compact, el => el.child(foot("right").right(0)));
    };
    const panelButton = (p) => {
      const on = open === p.id;
      return h_flex().id(`panel-${p.id}`).h(28).px(9).gap(6).flex_none().items_center().rounded(7)
        .accessibility_label(p.label).tooltip(`${p.label}  ${p.key}`)
        .text_size(12.5).when(on, el => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) collapse(false);
          else { run("layout.select", { stack: "panel-body", child: p.id }); run("layout.show", { id: "panel" }); }
        }).child(svg(p.icon).size(14)).when(panelLabels, el => el.child(p.label));
    };
    const windowIcon = name => svg(`mods/tabs/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : windows ? 28 : 22;
    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      .on_window_mouse_move(e => { if (e.pressed_button !== "left") this.pressed = null; })
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .child(div().relative().flex_initial().min_w(0).h_full()
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
          .children(shown.map(item)))
        .when(shown.length > 0, el => el.child(Scrollbar.horizontal("tab-scroll").viewport_from_layout().absolute().top(6).left(0).right(0).h(9))))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        // Full view is the panel header's own button (and Ctrl+Shift+Enter).
        .when(panelIcons, el => el.children(enabled.map(panelButton)))
        .when(w?.buttons, el => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
