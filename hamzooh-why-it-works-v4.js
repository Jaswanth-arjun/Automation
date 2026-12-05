/*!
 * HAMZOOH – "Why it works" animation v4: "Problem -> Fix" story  (drop-in, no library)
 *
 * Your four manual pain points and the four HAMZOOH benefits line up one-to-one,
 * so the animation tells that story:
 *
 *   1. Heading rises word by word; the blue serif "HAMZOOH agent." is wiped in left -> right
 *   2. Both cards fade up. Manual bullets appear; HAMZOOH points wait, dimmed
 *   3. Pair by pair: a manual pain point gets crossed out, and its HAMZOOH
 *      counterpart lights up (gold number pops, soft gold halo)
 *   4. Finale: the HAMZOOH card gives one soft glow + light sweep; then hover
 *      spotlight/tilt becomes active on desktop
 *
 * Finds the section by its text — no markup edits needed. Plays once.
 * Respects prefers-reduced-motion (override: window.HZ_FORCE_MOTION = true).
 */
(function () {
  "use strict";
  if (window.__hzWhy4) return;
  window.__hzWhy4 = true;

  var reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches && !window.HZ_FORCE_MOTION;
  if (reduce) return;

  var EASE = "cubic-bezier(.22,1,.36,1)";
  var css = `
  .hz4-sec{overflow-x:clip}
  .hz4-up{opacity:0;translate:0 14px;transition:opacity .9s ${EASE},translate .9s ${EASE}}
  .hz4-in .hz4-up{opacity:1;translate:none}
  .hz4-w{display:inline-block;overflow:hidden;vertical-align:bottom;padding:0 .03em .16em;margin-bottom:-.16em}
  .hz4-wi{display:inline-block;transform:translateY(115%);transition:transform .95s ${EASE};transition-delay:var(--d,0s)}
  .hz4-in .hz4-wi{transform:none}
  .hz4-acc{clip-path:inset(-15% 101% -15% -2%);transition:clip-path 1.3s ${EASE} .55s}
  .hz4-in .hz4-acc{clip-path:inset(-15% -4% -15% -2%)}
  .hz4-card{position:relative;opacity:0;translate:0 34px;scale:.97;
            transition:opacity .9s ${EASE},translate 1s ${EASE},scale 1s ${EASE},transform .45s ${EASE},box-shadow .35s ${EASE};
            transition-delay:var(--d,0s),var(--d,0s),var(--d,0s),0s,0s}
  .hz4-in .hz4-card{opacity:1;translate:none;scale:1}
  .hz4-live .hz4-card{transition-delay:0s}
  .hz4-live .hz4-card:hover{box-shadow:0 22px 48px rgba(15,18,38,.14)}
  .hz4-layer{position:absolute;inset:0;border-radius:inherit;overflow:hidden;pointer-events:none;z-index:0}
  .hz4-glow{position:absolute;inset:0;opacity:0;transition:opacity .4s ${EASE}}
  .hz4-shine{position:absolute;top:-20%;bottom:-20%;left:0;width:38%;opacity:0;transform:translateX(-140%) skewX(-18deg)}
  .hz4-li{opacity:0;translate:0 12px;border-radius:10px;
          transition:opacity .6s ${EASE},translate .7s ${EASE};transition-delay:var(--d,0s)}
  .hz4-lists .hz4-li{opacity:1;translate:none}
  .hz4-lists .hz4-lr{opacity:.3}
  .hz4-lists .hz4-lr.hz4-lit{opacity:1}
  .hz4-lists .hz4-ll.hz4-done{opacity:.55}
  .hz4-t{background:linear-gradient(currentColor,currentColor) no-repeat 0 60%/0% 1.5px;
         -webkit-box-decoration-break:clone;box-decoration-break:clone;transition:background-size .8s ${EASE}}
  .hz4-done .hz4-t{background-size:100% 1.5px}`;
  var st = document.createElement("style");
  st.textContent = css;
  document.head.appendChild(st);

  function norm(s) { return (s || "").replace(/\s+/g, " ").trim().toLowerCase(); }
  function findByText(root, sel, text) {
    var els = root.querySelectorAll(sel);
    for (var i = 0; i < els.length; i++) if (norm(els[i].textContent) === text) return els[i];
    return null;
  }
  function cardOf(a, b) {
    var el = a;
    while (el.parentElement && !el.parentElement.contains(b)) el = el.parentElement;
    return el;
  }
  // wrap words in a rising mask, skipping the accent element
  function wrapWords(root, skip) {
    var idx = 0;
    var w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), nodes = [];
    while (w.nextNode()) if (!(skip && skip.contains(w.currentNode))) nodes.push(w.currentNode);
    nodes.forEach(function (n) {
      var frag = document.createDocumentFragment();
      n.textContent.split(/(\s+)/).forEach(function (p) {
        if (!p) return;
        if (/^\s+$/.test(p)) { frag.appendChild(document.createTextNode(" ")); return; }
        var o = document.createElement("span"); o.className = "hz4-w";
        var i = document.createElement("span"); i.className = "hz4-wi"; i.textContent = p;
        i.style.setProperty("--d", (0.12 + idx++ * 0.1) + "s");
        o.appendChild(i); frag.appendChild(o);
      });
      n.parentNode.replaceChild(frag, n);
    });
  }
  function layerFor(card, glowColor, shineColor) {
    var layer = document.createElement("div"); layer.className = "hz4-layer"; layer.setAttribute("aria-hidden", "true");
    var glow = document.createElement("div"); glow.className = "hz4-glow";
    var shine = document.createElement("div"); shine.className = "hz4-shine";
    shine.style.background = "linear-gradient(90deg,transparent," + shineColor + ",transparent)";
    layer.appendChild(glow); layer.appendChild(shine);
    card.insertBefore(layer, card.firstChild);
    return { glow: glow, shine: shine, color: glowColor };
  }

  function setup() {
    var heading = null, hs = document.querySelectorAll("h1,h2,h3");
    for (var i = 0; i < hs.length; i++)
      if (norm(hs[i].textContent).indexOf("manual grind vs") === 0) { heading = hs[i]; break; }
    if (!heading) return false;
    var section = heading.closest("section") || heading.parentElement.parentElement;
    var sel = "h1,h2,h3,h4,h5,p,div,span";
    var tM = findByText(section, sel, "manual job hunt");
    var tA = findByText(section, sel, "with hamzooh agent");
    if (!tM || !tA) return false;
    if (section.classList.contains("hz4-sec")) return true;
    section.classList.add("hz4-sec");

    var left = cardOf(tM, tA), right = cardOf(tA, tM);
    var eyebrow = findByText(section, "p,span,div", "why it works");

    /* --- initial state --- */
    heading.setAttribute("aria-label", heading.textContent.replace(/\s+/g, " ").trim());
    var acc = heading.querySelector("*"); // the blue serif part, if it is its own element
    wrapWords(heading, acc);
    if (acc) acc.classList.add("hz4-acc");
    if (eyebrow) eyebrow.classList.add("hz4-up");

    left.classList.add("hz4-card"); right.classList.add("hz4-card");
    left.style.setProperty("--d", "0.75s"); right.style.setProperty("--d", "0.95s");
    var L = layerFor(left, "rgba(47,85,245,.07)", "rgba(47,85,245,.10)");
    var R = layerFor(right, "rgba(255,194,26,.16)", "rgba(255,255,255,.14)");

    var liL = [].slice.call(left.querySelectorAll("li")), liR = [].slice.call(right.querySelectorAll("li"));
    liL.forEach(function (li, i) {
      li.classList.add("hz4-li", "hz4-ll");
      li.style.setProperty("--d", (1.7 + i * 0.12) + "s");
      var t = document.createElement("span"); t.className = "hz4-t";
      while (li.firstChild) t.appendChild(li.firstChild);
      li.appendChild(t);
    });
    liR.forEach(function (li, i) {
      li.classList.add("hz4-li", "hz4-lr");
      li.style.setProperty("--d", (1.9 + i * 0.12) + "s");
    });

    /* --- timeline --- */
    var live = false;
    function resolve(i) {
      if (liL[i]) liL[i].classList.add("hz4-done");
      setTimeout(function () {
        var li = liR[i]; if (!li) return;
        li.classList.add("hz4-lit");
        li.animate([{ boxShadow: "0 0 0 0 rgba(255,194,26,.30)" }, { boxShadow: "0 0 0 10px rgba(255,194,26,0)" }],
                   { duration: 1100, easing: "ease-out" });
        var n = li.firstElementChild;
        if (n && /^\d+\.?$/.test((n.textContent || "").trim()))
          n.animate([{ transform: "scale(1)" }, { transform: "scale(1.5)", offset: .35 }, { transform: "scale(1)" }],
                    { duration: 650, easing: EASE });
      }, 380);
    }
    function finale() {
      R.shine.animate([{ opacity: 0, transform: "translateX(-140%) skewX(-18deg)" }, { opacity: 1, offset: .25 },
                       { opacity: 0, transform: "translateX(380%) skewX(-18deg)" }], { duration: 1400, easing: "ease-in-out" });
      right.animate([{ boxShadow: "0 0 0 0 rgba(255,194,26,0)" }, { boxShadow: "0 0 44px 2px rgba(255,194,26,.28)", offset: .45 },
                     { boxShadow: "0 0 0 0 rgba(255,194,26,0)" }], { duration: 1600, easing: "ease-in-out" });
      live = true; section.classList.add("hz4-live");
    }
    function play() {
      section.classList.add("hz4-in");
      setTimeout(function () { section.classList.add("hz4-lists"); }, 100);
      var start = 3000;
      liL.concat(liR).forEach(function (li) { setTimeout(function () { li.style.setProperty("--d", "0s"); }, 2600); });
      for (var k = 0; k < liR.length; k++) (function (k) { setTimeout(function () { resolve(k); }, start + k * 1000); })(k);
      setTimeout(finale, start + liR.length * 1000 + 500);
    }
    var io = new IntersectionObserver(function (e) {
      if (e[0].isIntersecting) { play(); io.disconnect(); }
    }, { threshold: 0.3 });
    io.observe(section);

    /* --- desktop spotlight + tilt --- */
    [[left, L], [right, R]].forEach(function (pair) {
      var card = pair[0], layer = pair[1];
      card.addEventListener("pointermove", function (e) {
        if (!live || e.pointerType !== "mouse") return;
        var r = card.getBoundingClientRect();
        var x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
        card.style.transform = "perspective(1000px) translateY(-5px) rotateX(" + ((0.5 - y) * 4) + "deg) rotateY(" + ((x - 0.5) * 4) + "deg)";
        layer.glow.style.background = "radial-gradient(420px circle at " + x * 100 + "% " + y * 100 + "%," + layer.color + ",transparent 60%)";
        layer.glow.style.opacity = "1";
      });
      card.addEventListener("pointerleave", function () { card.style.transform = ""; layer.glow.style.opacity = "0"; });
    });
    return true;
  }

  function start() {
    if (setup()) return;
    var n = 0, mo = new MutationObserver(function () { if (setup() || ++n > 200) mo.disconnect(); });
    mo.observe(document.body, { childList: true, subtree: true });
    setTimeout(function () { mo.disconnect(); }, 15000);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
