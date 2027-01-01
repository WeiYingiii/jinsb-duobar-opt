// DuoBar 2.1.6 优化版 — 适配 iPhone 16 Pro Max（120Hz，scale 3）/ iOS 27.2.1
// Same drawing/geometry as com.34306.duobar 2.0-beta.1; only scheduling/caching changed:
//  1) Render cache stored on the duo layer's name. (The original WeakMap was keyed by the
//     JS proxy wrapper, which jinsb recreates on every message, so it never hit and all
//     ~10 shape layers + the label were destroyed/rebuilt on every single update.)
//  2) layoutSubviews is throttled to ~12Hz with a trailing settle update. The duo view is
//     a subview of the status-bar foreground view, so it already inherits every animation
//     transform/alpha at full 120Hz; it does not need repositioning per frame.
//  3) Unchanged data/bounds/prefs signature skips the full view-tree walk (with a forced
//     settle walk shortly after, plus the original 5s safety refresh).
//  4) Tree walk no longer convertRects non-candidate nodes, captures the signal color once,
//     and does not fetch subviews twice.
//  5) setFrame/setHidden/bringSubviewToFront only when something actually changed
//     (bringSubviewToFront on every layout could retrigger layoutSubviews).
//  6) Colors, CGColors, font and NSProcessInfo are cached instead of recreated per render.
//  7) Frame origin is snapped to the physical pixel grid (1/3pt on 16 Pro Max), not 1pt.
const UIView = cls("UIView");
const UIColor = cls("UIColor");
const UIBezierPath = cls("UIBezierPath");
const CAShapeLayer = cls("CAShapeLayer");
const UILabel = cls("UILabel");
const UIFont = cls("UIFont");
const NSProcessInfo = cls("NSProcessInfo");

let enabled = true;
let wifiState = 3;
let cellularBars = 4;
let airplaneMode = false;
let batteryPct = 100;
let batteryCharging = false;
let lowPower = false;
let cellType = "";   // 蜂窝网络类型（5G/4G/LTE…），从状态栏文字标签捕获

const DEG = d => d * Math.PI / 180.0;
const TAG = 0x44554F;
const PX = (typeof device !== "undefined" && device && device.scale) || 3;
const snap = v => Math.round(v * PX) / PX;

// ---- cached prefs (pref() is local, but no need to re-read 5x per update) ----
const P = { showPercent: true, scale: 100, colorMode: "自适应", offsetX: 0, offsetY: 0 };
function readPrefs() {
  P.showPercent = pref("showPercent") !== false;
  P.scale = Number(pref("scale")) || 100;
  // 兼容旧版英文选项值
  const cm = pref("colorMode");
  P.colorMode = cm === "White" ? "白色" : cm === "Black" ? "黑色" : (cm === "白色" || cm === "黑色") ? cm : "自适应";
  P.offsetX = Number(pref("offsetX")) || 0;
  P.offsetY = Number(pref("offsetY")) || 0;
}
readPrefs();

// ---- cached colors / font / process info ----
let C = null;
function colors() {
  if (C) return C;
  const white = UIColor.whiteColor(), black = UIColor.blackColor(), clear = UIColor.clearColor();
  const inactiveW = UIColor.colorWithWhite_alpha_(1.0, 0x55 / 255.0);
  const inactiveB = UIColor.colorWithWhite_alpha_(0.0, 0x38 / 255.0);
  const charging = UIColor.colorWithRed_green_blue_alpha_(52 / 255, 199 / 255, 89 / 255, 1);
  const lowPwr = UIColor.colorWithRed_green_blue_alpha_(1.0, 204 / 255, 0, 1);
  const lowBatt = UIColor.colorWithRed_green_blue_alpha_(1.0, 59 / 255, 48 / 255, 1);
  C = {
    white, black, clearCG: clear.CGColor(),
    inactiveW, inactiveB, inactiveWCG: inactiveW.CGColor(), inactiveBCG: inactiveB.CGColor(),
    chargingCG: charging.CGColor(), lowPwrCG: lowPwr.CGColor(), lowBattCG: lowBatt.CGColor(),
  };
  return C;
}
const fontCache = new Map();
function pctFont(sz) {
  let f = fontCache.get(sz);
  if (!f) { f = UIFont.systemFontOfSize_weight_(92.0 * (sz / 436.0), 0.4); fontCache.set(sz, f); }
  return f;
}
let procInfo = null;
function readLowPower() {
  try {
    if (!procInfo) procInfo = NSProcessInfo.processInfo();
    lowPower = !!procInfo.isLowPowerModeEnabled();
  } catch (e) { lowPower = false; }
}

// Remove a duo left by a previous run. It only ever lives inside a status bar,
// so scan those instead of every UIView in SpringBoard.
for (const bar of views("STUIStatusBar")) {
  try {
    const host = bar.foregroundView() || bar;
    const old = host.viewWithTag_(TAG);
    if (old) old.removeFromSuperview();
  } catch (e) {}
}

function isKnownGlyph(cn) {
  if (!cn.startsWith("STUIStatusBar")) return false;
  return cn.includes("Battery") || cn.includes("Wifi") || cn.includes("Cellular") || cn.includes("Signal") || cn.includes("AirplaneMode");
}
function isStatusPrefix(cn) {
  return cn.startsWith("STUIStatusBar") || cn.startsWith("_STUIStatusBar") || cn.startsWith("_UIStatusBar") || cn.startsWith("UIStatusBar");
}
function rectUnion(a, b) {
  if (!a) return b;
  const x1 = Math.min(a[0], b[0]);
  const y1 = Math.min(a[1], b[1]);
  const x2 = Math.max(a[0] + a[2], b[0] + b[2]);
  const y2 = Math.max(a[1] + a[3], b[1] + b[3]);
  return [x1, y1, x2 - x1, y2 - y1];
}

function walkTree(view, host, rightEdgeX, active, state, subsIn) {
  let subs = subsIn;
  if (!subs) { try { subs = view.subviews(); } catch (e) {} }
  if (!subs) return;
  for (let i = 0; i < subs.length; i++) {
    const sub = subs[i];
    if (!sub) continue;
    let tag = 0;
    try { tag = sub.tag(); } catch (e) {}
    if (tag === TAG) continue;                       // our duo view: prune, no further calls

    let cn = "";
    try { cn = String(sub.class().description()); } catch (e) { continue; }

    if (!state.sigColor && cn.includes("SignalView")) {
      try { const c = sub.valueForKey_("activeColor"); if (c) state.sigColor = c; } catch (e) {}
    } else if (cn.includes("String") || cn.includes("Label")) {
      if (!state.sigColor) {
        try { const c = sub.textColor(); if (c) state.lblColor = c; } catch (e) {}
      }
      // Wi-Fi 断开/关闭时捕获蜂窝类型文字（5G/4G/LTE/SOS…），画到圈圈中间
      if (wifiState <= 0 && !airplaneMode && !state.cellType) {
        try {
          const t = String(sub.text() || "").trim();
          if (/^(5G\+?|5GA|5G UC|5G UW|4G|LTE|3G|2G|EDGE|GPRS|E|G|1x|SOS|无服务)$/i.test(t)) state.cellType = t.toUpperCase();
        } catch (e) {}
      }
    }

    let childSubs = null;
    try { childSubs = sub.subviews(); } catch (e) {}
    const leaf = (!childSubs || childSubs.length === 0);
    const known = isKnownGlyph(cn);

    // Only glyph candidates need their rect converted; containers just recurse.
    if (!known && !(leaf && isStatusPrefix(cn))) {
      if (!leaf) walkTree(sub, host, rightEdgeX, active, state, childSubs);
      continue;
    }

    let r = null;
    try { r = sub.superview().convertRect_toView_(sub.frame(), host); } catch (e) {}
    if (r) {
      const rightRegion = (r[0] + r[2] / 2.0) > rightEdgeX;
      const match = known || (rightRegion && r[2] > 1.0);
      if (match) {
        const wasHiddenByUs = (tag === TAG + 1);
        if (active) {
          const wasVisible = (!sub.isHidden() && sub.alpha() > 0.02) || wasHiddenByUs;
          if (wasVisible) {
            state.anyVisible = true;
            state.cluster = rectUnion(state.cluster, r);
            if (cn.includes("BatteryView") && r[3] > 1.0) {
              if (!state.battRect || r[3] < state.battRect[3]) state.battRect = r;
            }
          }
          if (!wasHiddenByUs) {
            sub.setHidden_(true);
            sub.setTag_(TAG + 1);
            whenGone(sub, "setHidden:", 0);
          }
        } else if (wasHiddenByUs) {
          sub.setHidden_(false);
          sub.setTag_(0);
        }
      }
    }
    if (!leaf) walkTree(sub, host, rightEdgeX, active, state, childSubs);
  }
}

function renderDuo(duo, tint, sz) {
  const pct = Math.max(0, Math.min(100, Math.round(batteryPct)));
  const lvl = pct / 100.0;
  const mode = P.colorMode;
  const showPercent = P.showPercent;
  const col = colors();

  let active = tint || col.white;
  if (mode === "白色") active = col.white;
  if (mode === "黑色") active = col.black;

  let tintKey = mode;
  if (mode === "自适应") {
    try { tintKey = String(active.description()); } catch (e) { tintKey = "自适应?"; }
  }
  const key = [sz, pct, batteryCharging, lowPower, wifiState, cellularBars, airplaneMode, mode, showPercent, tintKey, wifiState <= 0 ? cellType : ""].join("|");

  const root = duo.layer();
  // Persistent per-view render cache: survives proxy-wrapper identity changes.
  try { if (root.name() === key) return; } catch (e) {}

  const w = sz, h = sz;
  const s = Math.min(w, h) / 436.0;
  const X = v => w / 2.0 + (v - 237.0) * s;
  const Y = v => h / 2.0 + (v - 211.0) * s;

  const existingLayers = root.sublayers() || [];
  for (let i = existingLayers.length - 1; i >= 0; i--) existingLayers[i].removeFromSuperlayer();
  const oldViews = duo.subviews() || [];
  for (let i = oldViews.length - 1; i >= 0; i--) oldViews[i].removeFromSuperview();

  const isBlack = (mode === "黑色");
  const inactiveCG = isBlack ? col.inactiveBCG : col.inactiveWCG;
  const activeCG = active.CGColor();

  let bcolCG = activeCG;
  if (batteryCharging) bcolCG = col.chargingCG;
  else if (lowPower) bcolCG = col.lowPwrCG;
  else if (pct <= 20) bcolCG = col.lowBattCG;

  const cx = X(237), cy = Y(211), r = 163.0 * s;
  const ringW = 26.0 * s;

  function addArc(a0, a1, strokeCG) {
    const p = UIBezierPath.bezierPathWithArcCenter_radius_startAngle_endAngle_clockwise_([cx, cy], r, DEG(a0), DEG(a1), true);
    const l = CAShapeLayer.layer();
    l.setPath_(p.CGPath());
    l.setStrokeColor_(strokeCG);
    l.setFillColor_(col.clearCG);
    l.setLineWidth_(ringW);
    l.setLineCap_("round");
    root.addSublayer_(l);
  }

  const start = 151.5, sweep = 237.0;

  if (!showPercent) {
    addArc(start, start + sweep, inactiveCG);
    if (lvl > 0) addArc(start, start + sweep * lvl, bcolCG);
  } else {
    const oStart = 151.5, oEnd = 388.5;
    const full = (pct >= 100);
    const leftTopEnd = full ? 231.0 : 236.0;
    const rightTopStart = full ? 309.0 : 304.0;
    addArc(oStart, leftTopEnd, inactiveCG);
    addArc(rightTopStart, oEnd, inactiveCG);

    const progressEnd = oStart + sweep * lvl;
    const leftProgEnd = Math.min(progressEnd, leftTopEnd);
    if (leftProgEnd > oStart) addArc(oStart, leftProgEnd, bcolCG);
    if (progressEnd > rightTopStart) addArc(rightTopStart, Math.min(progressEnd, oEnd), bcolCG);

    const lbl = UILabel.alloc().initWithFrame_([0, Y(60) - 55 * s, w, 110 * s]);
    lbl.setText_(String(pct));
    lbl.setFont_(pctFont(sz));
    lbl.setTextColor_(active);
    lbl.setTextAlignment_(1);
    duo.addSubview_(lbl);
  }

  const dotx = [143, 202, 272, 331];
  const doty = [342, 372, 372, 342];
  const shownCell = airplaneMode ? 0 : cellularBars;
  for (let i = 0; i < 4; i++) {
    const dp = UIBezierPath.bezierPathWithArcCenter_radius_startAngle_endAngle_clockwise_([X(dotx[i]), Y(doty[i])], 18.0 * s, 0, DEG(360), true);
    const dl = CAShapeLayer.layer();
    dl.setPath_(dp.CGPath());
    dl.setFillColor_(shownCell > i ? activeCG : inactiveCG);
    root.addSublayer_(dl);
  }

  if (wifiState >= 1 || (wifiState === 0 && !cellType && !airplaneMode)) {
    const wifiW = 21.0 * s;
    const a1 = UIBezierPath.bezierPath();
    a1.moveToPoint_([X(171), Y(194)]);
    a1.addCurveToPoint_controlPoint1_controlPoint2_([X(304), Y(194)], [X(205), Y(160)], [X(269), Y(160)]);
    const l1 = CAShapeLayer.layer();
    l1.setPath_(a1.CGPath());
    l1.setStrokeColor_(wifiState >= 2 ? activeCG : inactiveCG);
    l1.setFillColor_(col.clearCG);
    l1.setLineWidth_(wifiW);
    l1.setLineCap_("round");
    root.addSublayer_(l1);

    const a2 = UIBezierPath.bezierPath();
    a2.moveToPoint_([X(199), Y(224)]);
    a2.addCurveToPoint_controlPoint1_controlPoint2_([X(277), Y(224)], [X(220), Y(203)], [X(256), Y(203)]);
    const l2 = CAShapeLayer.layer();
    l2.setPath_(a2.CGPath());
    l2.setStrokeColor_(wifiState >= 1 ? activeCG : inactiveCG);
    l2.setFillColor_(col.clearCG);
    l2.setLineWidth_(wifiW);
    l2.setLineCap_("round");
    root.addSublayer_(l2);

    const tp = UIBezierPath.bezierPath();
    tp.moveToPoint_([X(237), Y(238)]);
    tp.addCurveToPoint_controlPoint1_controlPoint2_([X(215), Y(255)], [X(223), Y(238)], [X(215), Y(247)]);
    tp.addCurveToPoint_controlPoint1_controlPoint2_([X(233), Y(279)], [X(215), Y(262)], [X(226), Y(273)]);
    tp.addCurveToPoint_controlPoint1_controlPoint2_([X(242), Y(279)], [X(236), Y(282)], [X(239), Y(282)]);
    tp.addCurveToPoint_controlPoint1_controlPoint2_([X(260), Y(255)], [X(249), Y(273)], [X(260), Y(262)]);
    tp.addCurveToPoint_controlPoint1_controlPoint2_([X(237), Y(238)], [X(260), Y(247)], [X(251), Y(238)]);
    tp.closePath();
    const tl = CAShapeLayer.layer();
    tl.setPath_(tp.CGPath());
    tl.setFillColor_(activeCG);
    root.addSublayer_(tl);
  } else if (!airplaneMode && cellType) {
    // Wi-Fi 断开/关闭：圈圈中间显示蜂窝网络类型（5G/4G/LTE…）
    const len = cellType.length;
    const fs = (len <= 2 ? 150 : len === 3 ? 118 : 96) * s;
    const lbl = UILabel.alloc().initWithFrame_([0, Y(215) - fs * 0.62, w, fs * 1.24]);
    lbl.setText_(cellType);
    lbl.setFont_(UIFont.systemFontOfSize_weight_(fs, 0.55));
    lbl.setTextColor_(active);
    lbl.setTextAlignment_(1);
    duo.addSubview_(lbl);
  } else if (airplaneMode) {
    const YA = v => Y(v - 18.0);
    const p = UIBezierPath.bezierPath();
    p.moveToPoint_([X(237), YA(143)]);
    p.addCurveToPoint_controlPoint1_controlPoint2_([X(225), YA(163)], [X(230), YA(143)], [X(226), YA(151)]);
    p.addLineToPoint_([X(221), YA(205)]);
    p.addLineToPoint_([X(165), YA(239)]);
    p.addCurveToPoint_controlPoint1_controlPoint2_([X(156), YA(257)], [X(157), YA(244)], [X(154), YA(251)]);
    p.addCurveToPoint_controlPoint1_controlPoint2_([X(174), YA(261)], [X(158), YA(263)], [X(166), YA(264)]);
    p.addLineToPoint_([X(221), YA(244)]);
    p.addLineToPoint_([X(220), YA(278)]);
    p.addLineToPoint_([X(196), YA(297)]);
    p.addCurveToPoint_controlPoint1_controlPoint2_([X(193), YA(311)], [X(191), YA(301)], [X(190), YA(307)]);
    p.addCurveToPoint_controlPoint1_controlPoint2_([X(207), YA(312)], [X(196), YA(315)], [X(202), YA(314)]);
    p.addLineToPoint_([X(237), YA(300)]);
    p.addLineToPoint_([X(267), YA(312)]);
    p.addCurveToPoint_controlPoint1_controlPoint2_([X(281), YA(311)], [X(272), YA(314)], [X(278), YA(315)]);
    p.addCurveToPoint_controlPoint1_controlPoint2_([X(278), YA(297)], [X(284), YA(307)], [X(283), YA(301)]);
    p.addLineToPoint_([X(254), YA(278)]);
    p.addLineToPoint_([X(253), YA(244)]);
    p.addLineToPoint_([X(300), YA(261)]);
    p.addCurveToPoint_controlPoint1_controlPoint2_([X(318), YA(257)], [X(308), YA(264)], [X(316), YA(263)]);
    p.addCurveToPoint_controlPoint1_controlPoint2_([X(309), YA(239)], [X(320), YA(251)], [X(317), YA(244)]);
    p.addLineToPoint_([X(253), YA(205)]);
    p.addLineToPoint_([X(249), YA(163)]);
    p.addCurveToPoint_controlPoint1_controlPoint2_([X(237), YA(143)], [X(248), YA(151)], [X(244), YA(143)]);
    p.closePath();
    const al = CAShapeLayer.layer();
    al.setPath_(p.CGPath());
    al.setFillColor_(activeCG);
    root.addSublayer_(al);
  }

  try { root.setName_(key); } catch (e) {}
}

// ---- scheduling state ----
let updating = false;
let lastUpdateAt = 0;
let lastWalkAt = 0;
let lastSig = "";
let trailing = false;   // throttled layout -> one settle update
let settling = false;   // signature-skipped layout -> one forced walk
let anchorCx = 0;       // 图标组在正常状态栏（靠右）时的中心 x，下拉控制中心/通知时锚定在此
let anchorW = 0;        // 记录 anchorCx 时的状态栏宽度（旋转时按比例换算）
let anchorRight = 0;    // 记录锚点时图标组的右边缘，下拉动画中右边缘一离开最大值就冻结锚点

function scheduleTrailing() {
  if (trailing) return;
  trailing = true;
  after(0.12, () => { trailing = false; refreshAll(); });
}
function scheduleSettle() {
  if (settling || trailing) return;
  settling = true;
  after(0.7, () => { settling = false; refreshAll(); });
}

function readData(self) {
  const d = self.currentData() || self.currentAggregatedData();
  if (!d) return;
  try {
    const w = d.wifiEntry();
    if (w) wifiState = w.isEnabled() ? w.displayValue() : -1;
  } catch (e) {}
  try {
    const ce = d.cellularEntry();
    if (ce) {
      cellularBars = ce.isEnabled() ? ce.displayValue() : -1;
      if (ce.isEnabled()) airplaneMode = false;
    }
  } catch (e) {}
  try {
    const ae = d.airplaneModeEntry();
    if (ae) airplaneMode = Boolean(ae.isEnabled());
  } catch (e) {}
  try {
    const be = d.mainBatteryEntry();
    if (be) {
      batteryPct = be.capacity();
      const bState = be.state();
      batteryCharging = (bState === 1 || bState === 2);
    }
  } catch (e) {}
  readLowPower();
}

function updateBar(self, force) {
  if (updating) return;
  updating = true;
  try {
    lastUpdateAt = Date.now();
    const host = self.foregroundView() || self;
    readData(self);

    let duo = host.viewWithTag_(TAG);
    const hb = host.bounds();
    const hbW = hb[2], hbH = hb[3];
    // 宿主视图在窗口中的位置：下拉控制中心时宿主本身可能整体移位，
    // 只锚定宿主内坐标不够，必须按屏幕坐标锚定。
    const win = self.window();
    let hostOriginX = 0, hostOriginY = 0, winW = hbW;
    try {
      if (win) {
        const o = host.convertPoint_toView_([0, 0], win);
        if (Math.abs(o[0]) < 4000 && Math.abs(o[1]) < 4000) { hostOriginX = o[0]; hostOriginY = o[1]; }
        winW = win.bounds()[2] || hbW;
      }
    } catch (e) {}

    if (duo && !force) {
      // Cheap signature: if nothing that affects placement/visibility/data changed
      // and we walked recently, skip the tree walk. A forced settle walk follows.
      const sig = [enabled, hbW, hbH, wifiState, cellularBars, airplaneMode,
        Math.round(batteryPct), batteryCharging, lowPower, cellType,
        P.showPercent, P.scale, P.colorMode, P.offsetX, P.offsetY,
        self.isHidden(), Math.round(self.alpha() * 10),
        host.isHidden(), Math.round(host.alpha() * 10),
        Math.round(hostOriginX), Math.round(hostOriginY)].join("|");
      if (sig === lastSig && Date.now() - lastWalkAt < 1200) {
        scheduleSettle();
        return;
      }
      lastSig = sig;
    }

    let created = false;
    if (!duo) {
      created = true;
      duo = UIView.alloc().initWithFrame_([0, 0, 28, 28]);
      duo.setTag_(TAG);
      duo.setUserInteractionEnabled_(false);
      whenGone(duo, "setHidden:", 1);
      host.addSubview_(duo);
      force = true;
    }

    const state = { cluster: null, battRect: null, anyVisible: false, sigColor: null, lblColor: null, cellType: "" };
    walkTree(host, host, hbW * 0.52, enabled, state, null);
    lastWalkAt = Date.now();
    if (state.cellType) cellType = state.cellType;

    const winVisible = win && !win.isHidden() && win.alpha() > 0.05 && !self.isHidden() && self.alpha() > 0.05;
    const show = enabled && state.anyVisible && winVisible;

    if (!show) {
      let applied = null;
      try { applied = duo.accessibilityIdentifier(); } catch (e) {}
      if (applied !== "hidden" || !duo.isHidden()) {
        duo.setHidden_(true);
        try { duo.setAccessibilityIdentifier_("hidden"); } catch (e) {}
      }
      // 过渡动画中图标组暂时不可见时，稍后强制复查，避免回到桌面后图标消失不恢复
      if (enabled && winVisible && !state.anyVisible) scheduleSettle();
      return;
    }

    const anchorH = state.battRect ? state.battRect[3] : (state.cluster ? state.cluster[3] : 13.0);
    const base = Math.max(20.0, Math.min(36.0, anchorH * 2.0));
    const sz = Math.round(Math.max(12.0, Math.min(64.0, base * (P.scale / 100.0))));
    const cy = (state.battRect ? (state.battRect[1] + state.battRect[3] / 2) : (state.cluster ? (state.cluster[1] + state.cluster[3] / 2) : hbH / 2)) - P.offsetY;
    // 下拉控制中心/通知栏时，系统会把信号/Wi-Fi/电池图标组移到屏幕中间，
    // 若按图标组中心定位，Duo 图标会跟着跑到中间。改为：图标组靠右（正常状态栏）
    // 时记录其中心为锚点；图标组离开右边缘时，x 锚定在记录位置（y 仍跟随当前行）。
    let cx;
    if (state.cluster && state.cluster[2] > 1.0) {
      const clusterCx = state.cluster[0] + state.cluster[2] / 2;
      const clusterRight = state.cluster[0] + state.cluster[2] + hostOriginX;  // 屏幕坐标
      if (clusterRight > winW * 0.82 && (winW !== anchorW || clusterRight >= anchorRight - 2)) {
        anchorCx = clusterCx + hostOriginX;   // 锚点存屏幕坐标
        anchorW = winW;
        anchorRight = clusterRight;
        cx = clusterCx;
      } else if (anchorCx && anchorW) {
        cx = anchorCx * (winW / anchorW) - hostOriginX;
      } else {
        cx = winW - 40.0 - hostOriginX;
      }
    } else {
      cx = anchorCx && anchorW ? anchorCx * (winW / anchorW) - hostOriginX : hbW - sz / 2 - 10.0;
    }
    cx += P.offsetX;
    // 只做极端值防护，水平偏移完整生效（不钳制到屏幕边缘内）
    const screenCx = Math.max(-sz, Math.min(winW + sz, cx + hostOriginX));
    cx = screenCx - hostOriginX;
    const fx = snap(cx - sz / 2), fy = snap(cy - sz / 2);

    const frameSig = fx + "," + fy + "," + sz;
    let applied = null;
    try { applied = duo.accessibilityIdentifier(); } catch (e) {}
    if (applied !== frameSig) {
      duo.setFrame_([fx, fy, sz, sz]);
      duo.setHidden_(false);
      try { duo.setAccessibilityIdentifier_(frameSig); } catch (e) {}
    } else if (duo.isHidden()) {
      duo.setHidden_(false);
    }
    if (created) host.bringSubviewToFront_(duo);  // 只在新建时置顶，避免反复置顶触发 layout 循环

    const tint = state.sigColor || state.lblColor || colors().white;
    renderDuo(duo, tint, sz);
  } catch (e) {
  } finally {
    updating = false;
  }
}

function refreshAll() {
  readPrefs();
  for (const bar of views("STUIStatusBar")) {
    try { updateBar(bar, true); } catch (e) {}
  }
}

after(1.5, () => {
  hook("STUIStatusBarIndicatorAirplaneModeItem", "imageForUpdate:", (self, orig, update) => {
    if (enabled) { airplaneMode = true; return null; }
    return orig();
  });
  hook("STUIStatusBar", "layoutSubviews", (self, orig) => {
    orig();
    if (!enabled || updating) return;
    // 120Hz layout bursts (Control Center / lock screen / rotation): the duo view
    // inherits the host's animation, so ~12Hz + trailing settle is plenty.
    if (Date.now() - lastUpdateAt < 80) { scheduleTrailing(); return; }
    updateBar(self, false);
  });
  refreshAll();
});
onPrefs(() => { readPrefs(); lastSig = ""; refreshAll(); });
onSwitch(on => { enabled = on; lastSig = ""; refreshAll(); });
every(5, refreshAll);
