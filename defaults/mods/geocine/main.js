// Geocine: the fork's own panels, as one mod so they share their git, icons, diff and preview
// code and look the same. Each block names a view in its props:
//   { "mod": "geocine", "props": { "view": "files" } }     the explorer (default)
//   { "view": "changes" }                                   uncommitted changes and their diffs
//   { "view": "graph" }                                     the commit graph and commit details
//   { "view": "tabs" }                                      the tab bar with the panel buttons
//   { "view": "full", "tab": "files"|"changes"|"graph" }    full mode as an overlay (layouts
//                                                           without the geocine panel)
// A view is a View class drawn inline (not a nested entity): the router hands it its own
// init/render/close, so Herdr's live updates (focus, spaces, theme) redraw it like any mod.
//
// A panel view (files, changes, graph) in full mode: the panel grown over the terminals
// (lib/nav.js). This router tells the view (props wide and full) and gives it the keyboard.
import { View, div } from "gpui-kit";
import { props, theme, nextCommand, shared } from "herdr";
import { VIEWS } from "./views/index.js";
import { inline } from "./lib/inline.js";
import { grownView, closeFull } from "./lib/nav.js";

const PANEL_VIEWS = ["files", "changes", "graph"];
const OPEN_FRESH = 5000;   // a palette pick older than this (ms) is not opened any more

export default class Geocine extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.name = VIEWS[p.view] ? p.view : "files";
    this.base = p;
    this.panel = PANEL_VIEWS.includes(this.name) && !p.wide;
    this.grown = false;
    this.view = inline(VIEWS[this.name], p, cx);
    if (!this.panel) return;
    // Keys for the geocine mod reach every copy on screen; the tab bar does most of them.
    cx?.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "goto") this.view.goto?.(cx);
        else if (c === "focus") this.view.handle?.focus?.();
        cx.notify();
      }
    });
  }

  render(cx) {
    const t = theme();
    if (this.panel) {
      const grown = grownView(this.name);
      if (grown !== this.grown) {
        this.grown = grown;
        this.view.update?.({ ...this.base, wide: grown, full: grown }, cx);
        // The terminals went away under the keyboard: the grown view takes it.
        if (grown) cx.timer.after(0, () => this.view.handle?.focus?.());
      }
      // A file or change picked in the command palette for this view: opened once, here.
      const want = shared("geocine.open");
      if (want?.view === this.name && want.at !== this.openedAt && Date.now() - want.at < OPEN_FRESH) {
        this.openedAt = want.at;
        cx.timer.after(0, (cx) => { this.view.openTarget?.(want, cx); this.view.handle?.focus?.(); cx.notify(); });
      }
    }
    // A view keeps the Preview and Diff it mounted (cx.new). When the mod's code reloads in
    // place (its files changed: an update, a hot reload), those belong to the old code and
    // can't be drawn any more: drop them, draw without them once, and let the view mount
    // fresh ones.
    let body;
    try { body = this.view.render(cx); this.revived = 0; }
    catch (e) {
      // Three tries in a row: something else is wrong, so the error shows rather than a loop.
      if (!/released and can no longer be mounted/.test(String(e?.message ?? e)) || (this.revived = (this.revived ?? 0) + 1) > 3) throw e;
      for (const k of Object.keys(this.view)) if (this.view[k]?.__entity) this.view[k] = null;
      cx.timer.after(0, (cx) => { this.view.revive?.(cx); cx.notify(); });
      body = div().size_full();
    }
    // The tab bar sits on the layout's chrome, so the active tab can join the sheet below it.
    return div().size_full().min_w(0).min_h(0).flex().flex_col().when(this.name !== "tabs", (el) => el.bg(t.background))
      // Esc with nothing left to close (the list has the keyboard, not a field) leaves full mode.
      .when(this.grown, (el) => el.on_key_down((e, cx) => {
        if (e.key === "escape" && !e.modifiers?.control && this.view.handle?.is_focused?.()) { closeFull(); cx.stop_propagation(); }
      }))
      .child(body);
  }

  close(cx) {
    return this.view?.close?.(cx);
  }
}
