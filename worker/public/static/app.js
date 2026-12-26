// Progressive enhancement only; every page works without JS.
(function () {
  "use strict";

  // KaTeX auto-render (loaded deferred from cdnjs only on pages that contain TeX).
  // Falls back to the plain text if the CDN is unavailable.
  var TEX_OPTS = {
    delimiters: [
      { left: "$$", right: "$$", display: true },
      { left: "\\[", right: "\\]", display: true },
      { left: "$", right: "$", display: false },
      { left: "\\(", right: "\\)", display: false },
    ],
    throwOnError: false,
    ignoredTags: ["script", "noscript", "style", "textarea", "pre", "code", "option", "input"],
  };
  function texIn(el) {
    if (typeof window.renderMathInElement !== "function") return;
    try {
      window.renderMathInElement(el, TEX_OPTS);
    } catch (e) {
      /* keep plain text */
    }
  }
  function renderTex() {
    document.querySelectorAll(".tex").forEach(texIn);
  }

  // Copy-to-clipboard buttons: <button data-copy="elementId">.
  function setupCopy() {
    document.querySelectorAll("[data-copy]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var el = document.getElementById(btn.getAttribute("data-copy"));
        if (!el || !navigator.clipboard) return;
        navigator.clipboard.writeText(el.textContent.trim()).then(function () {
          var label = btn.querySelector("span") || btn;
          var old = label.textContent;
          label.textContent = "Copied!";
          setTimeout(function () { label.textContent = old; }, 1500);
        });
      });
    });
  }

  // Client-side pre-check for uploads (the server re-checks everything).
  function setupUpload() {
    var form = document.querySelector(".upload-form");
    if (!form) return;
    form.addEventListener("submit", function (ev) {
      var input = form.querySelector('input[type="file"]');
      var f = input && input.files && input.files[0];
      if (f && f.size > 20 * 1024 * 1024) {
        ev.preventDefault();
        alert("PDFs must be 20 MB or smaller.");
      }
    });
  }

  // Navbar search dropdown (<details>): focus the box on open; close on outside click / Escape.
  // Phones: the ☰ menu (a CSS checkbox) closes on a tap outside it, or on Escape.
  function setupNavMenu() {
    var t = document.getElementById("nav-toggle");
    var links = document.querySelector(".nav-links");
    var burger = document.querySelector(".nav-burger");
    if (!t || !links) return;
    document.addEventListener("click", function (ev) {
      if (t.checked && ev.target !== t && !links.contains(ev.target) && !(burger && burger.contains(ev.target))) t.checked = false;
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && t.checked) t.checked = false;
    });
  }

  // Search page: on narrow screens the tips start folded, so results come first.
  function foldSearchTips() {
    var t = document.querySelector("details.search-help");
    if (t && window.matchMedia && window.matchMedia("(max-width: 991.98px)").matches) t.open = false;
  }

  // Paper pages: the left and right arrow keys follow ‹ and ›, unless the reader is typing, in a
  // dialog, or on something that uses the keys itself.
  function setupPaperKeys() {
    var nav = document.querySelector(".paper-nav");
    if (!nav) return;
    document.addEventListener("keydown", function (ev) {
      if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
      if (ev.defaultPrevented || ev.repeat || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      var t = ev.target;
      if (t && t.closest && t.closest("input, textarea, select, [contenteditable], [role=tablist], [role=listbox], [role=menu], .katex-display")) return;
      if (document.querySelector("dialog[open]")) return;
      var a = nav.querySelector(ev.key === "ArrowLeft" ? "a.prev" : "a.next");
      if (a) { ev.preventDefault(); location.href = a.href; }
    });
  }

  function setupNavSearch() {
    var d = document.querySelector(".nav-search");
    if (!d) return;
    // The full hint doesn't fit a phone-width field; keep the part that teaches the 2024/123 shortcut.
    var field = d.querySelector("input");
    if (field && window.matchMedia && window.matchMedia("(max-width: 575.98px)").matches) field.placeholder = "Search, or go to 2024/123";
    d.addEventListener("toggle", function () {
      if (d.open) {
        var i = d.querySelector("input");
        if (i) i.focus();
      }
    });
    document.addEventListener("click", function (ev) {
      if (d.open && !d.contains(ev.target)) d.open = false;
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && d.open) {
        d.open = false;
        d.querySelector("summary").focus();
      }
    });
  }

  // Links to /YYYY/NNNN#upload or #comment-N: TeX rendering can shift the layout after the
  // browser's initial jump, so jump again (and once more on load, unless the reader has scrolled).
  function scrollToHash() {
    var id = location.hash.slice(1);
    if (id !== "upload" && !/^comment-\d+$/.test(id)) return;
    var f = document.getElementById(id);
    if (!f) return;
    f.scrollIntoView({ block: "start" });
    var y = window.scrollY;
    window.addEventListener("load", function () {
      if (Math.abs(window.scrollY - y) < 2) f.scrollIntoView({ block: "start" });
    });
  }

  // A card of papers by year (the homepage's, a bot's scanned papers): the ‹ › arrows, and a
  // bot card's year tiles, swap in another year's grid instead of leaving the page. The grid names
  // where its years come from (data-src: /__grid/YYYY, /u/<bot>/scanned/YYYY). Fragments are
  // kept, so going back is instant.
  function setupGridNav() {
    if (!window.fetch) return;
    var got = {};
    // The fragment URL carries this script's ?v=, so a deploy never mixes old fragments in.
    var ver = ((document.currentScript && document.currentScript.src) || "").split("?")[1] || "";
    function load(url) {
      if (!got[url]) {
        got[url] = fetch(url + (ver ? "?" + ver : "")).then(function (r) {
          if (!r.ok) throw new Error(r.status);
          return r.text();
        });
        got[url].catch(function () { delete got[url]; });
      }
      return got[url];
    }
    document.querySelectorAll(".home-grid[data-src]").forEach(function (grid) {
      var card = grid.closest(".eprintCard");
      if (!card) return;
      card.addEventListener("click", function (ev) {
        var a = ev.target.closest && ev.target.closest("a[data-grid-year]");
        if (!a || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button) return;
        var cur = card.querySelector(".home-grid");
        if (!cur) return;
        ev.preventDefault();
        var year = a.getAttribute("data-grid-year");
        if (year === cur.getAttribute("data-year")) return;
        // ‹ and a newer year's tile bring the grid in from the left, › and an older one from the right.
        var arrow = a.classList.contains("grid-nav");
        var prev = arrow ? a.classList.contains("prev") : Number(year) > Number(cur.getAttribute("data-year"));
        cur.classList.add("loading");
        load(cur.getAttribute("data-src") + year).then(function (frag) {
          var t = document.createElement("template");
          t.innerHTML = frag.trim();
          var next = t.content.firstElementChild;
          next.classList.add(prev ? "from-prev" : "from-next");
          cur.replaceWith(next);
          // Outline the year's tile, as the year page does.
          var y = next.getAttribute("data-year");
          card.querySelectorAll(".year-tile").forEach(function (tile) {
            var on = tile.getAttribute("data-year") === y;
            tile.classList.toggle("sel", on);
            if (on) tile.setAttribute("aria-current", "true");
            else tile.removeAttribute("aria-current");
          });
          if (!arrow) return;
          var focus = next.querySelector("a.grid-nav" + (prev ? ".prev" : ".next")) || next.querySelector("a.grid-nav");
          if (focus) focus.focus({ preventScroll: true });
        }, function () {
          location.href = a.href;
        });
      });
    });
  }

  // Navbar account link. Pages are publicly cached, so the server always renders "Log in"; the
  // display-only oc_login cookie ({n: name, a: photo URL}, set at log-in, never trusted by the
  // server) swaps in the person's photo, or their initials.
  function initialsOf(name) {
    var w = name.trim().split(/\s+/);
    var first = Array.from(w[0] || "?")[0] || "?";
    var last = w.length > 1 ? Array.from(w[w.length - 1])[0] : "";
    return (first + last).toUpperCase();
  }
  function avatarEl(name, photo) {
    var span = document.createElement("span");
    span.className = "avatar";
    span.textContent = initialsOf(name);
    if (!/^https:\/\//.test(photo || "") && !/^\/u\/[\w-]+\/avatar\.jpg(\?v=\d+)?$/.test(photo || "")) return span;
    var img = document.createElement("img");
    img.className = "avatar";
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.onerror = function () { img.replaceWith(span); };
    img.src = photo;
    return img;
  }
  // The display-only oc_login cookie ({n: name, a: photo}) says who is logged in, or null.
  function loginInfo() {
    var m = document.cookie.match(/(?:^|;\s*)oc_login=([^;]+)/);
    var info = null;
    try { info = m && JSON.parse(decodeURIComponent(m[1])); } catch (e) { /* ignore a malformed cookie */ }
    return info && typeof info.n === "string" && info.n ? info : null;
  }
  function setupAccountLink() {
    var a = document.querySelector(".nav-account");
    if (!a) return;
    var menu = document.querySelector(".nav-login");
    var info = loginInfo();
    if (info) {
      a.textContent = "";
      a.classList.add("has-avatar");
      a.title = info.n;
      a.setAttribute("aria-label", "Your account (" + info.n + ")");
      a.appendChild(avatarEl(info.n, info.a));
      if (menu) menu.remove();
    } else if (location.pathname !== "/account") {
      a.href = "/account?next=" + encodeURIComponent(location.pathname + location.search + location.hash);
      a.setAttribute("data-login", "");
      if (menu) {
        menu.firstElementChild.href = a.href;
        menu.firstElementChild.setAttribute("data-login", "");
      }
    }
  }

  // Log-in pop-up (the <dialog id="login-dialog"> from layout.ts). Any element with a data-login
  // attribute opens it in place instead of going to the full /account log-in page:
  //
  //   <a href="/account?next=/manuscripts/12" data-login="Log in or create an account to comment">…</a>
  //
  // - data-login is the pop-up's heading; leave it empty for "Log in or create an account".
  //   data-login-note, if set, is a line under the heading (e.g. what claiming authorship gets you).
  // - After logging in (which creates the account the first time) the person lands back on the
  //   link's ?next=, or on the current page when there is none (or the element isn't a link).
  //   A link to another page of ours (e.g. Report, /report?comment=12) lands on that page instead.
  // - Keep the href pointing at /account?next=... (or at a page that sends signed-out visitors to
  //   log in, like /report): it is what works without JS, on a modifier- or middle-click, for
  //   people already logged in, and on /account itself.
  // - Clicks are delegated from the document, so elements added later work too.
  // - From script: window.ocLogin(heading, next, note) opens it (all optional); it returns false when
  //   there is no pop-up on the page (logging in isn't switched on).
  function setupLoginDialog() {
    var dlg = document.getElementById("login-dialog");
    if (!dlg || typeof dlg.showModal !== "function") return;
    var title = document.getElementById("login-dialog-title");
    var note = document.getElementById("login-dialog-note");
    var DEFAULT_TITLE = title.textContent;
    var here = function () { return location.pathname + location.search + location.hash; };
    var returnTo = null;

    function open(heading, next, line) {
      if (dlg.open) return true;
      title.textContent = (heading || "").trim() || DEFAULT_TITLE;
      if (note) {
        note.textContent = (line || "").trim();
        note.hidden = !note.textContent;
      }
      dlg.querySelectorAll(".login-buttons input[name=next]").forEach(function (i) {
        i.value = next || here();
      });
      returnTo = document.activeElement;
      dlg.showModal();
      return true;
    }
    window.ocLogin = function (heading, next, line) { return open(heading, next, line); };

    document.addEventListener("click", function (ev) {
      if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      var el = ev.target.closest && ev.target.closest("[data-login]");
      if (!el || dlg.contains(el) || location.pathname === "/account" || loginInfo()) return;
      var next = null;
      if (el.tagName === "A" && el.href) {
        var u = new URL(el.href);
        if (u.origin === location.origin) next = u.pathname === "/account" ? u.searchParams.get("next") : u.pathname + u.search;
      }
      ev.preventDefault();
      open(el.getAttribute("data-login"), next, el.getAttribute("data-login-note"));
    });

    dlg.querySelector("[data-login-close]").addEventListener("click", function () { dlg.close(); });
    // A click on the backdrop lands on the <dialog> itself (the card fills it). Both ends of the
    // click must be outside, so a drag that starts on the card doesn't close it.
    var downOutside = false;
    dlg.addEventListener("pointerdown", function (ev) { downOutside = ev.target === dlg; });
    dlg.addEventListener("click", function (ev) {
      if (ev.target === dlg && downOutside) dlg.close();
      downOutside = false;
    });
    // Esc closes the dialog (natively); keep it from also folding the phone menu behind it.
    dlg.addEventListener("keydown", function (ev) { if (ev.key === "Escape") ev.stopPropagation(); });
    dlg.addEventListener("close", function () {
      if (returnTo && returnTo.focus && document.contains(returnTo)) returnTo.focus();
      returnTo = null;
    });
    // Coming back from the provider with the Back button restores the page as it was: closed.
    window.addEventListener("pageshow", function (ev) { if (ev.persisted && dlg.open) dlg.close(); });
  }

  // Submit an original manuscript: "+ Add author" / remove rows, the chosen PDF's name in the
  // drop zone, and Write / Preview for the abstract (Preview typesets it as the manuscript page will).
  // /account's photo picker: an uploaded photo is cropped to a square and made a small JPEG here
  // (which also drops its metadata), then shown and picked; Save sends it.
  function setupPhotoPicker() {
    var input = document.querySelector('.photo-new input[type="file"]');
    if (!input || !window.createImageBitmap || !window.DataTransfer) return;
    var SIZE = 400, MAX = 120 * 1024;
    input.addEventListener("change", function () {
      var file = input.files && input.files[0];
      if (!file) return;
      createImageBitmap(file).then(function (img) {
        var side = Math.min(img.width, img.height);
        var c = document.createElement("canvas");
        c.width = c.height = Math.min(SIZE, side);
        var g = c.getContext("2d");
        g.fillStyle = "#fff";
        g.fillRect(0, 0, c.width, c.height);
        g.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, c.width, c.height);
        var encode = function (q) {
          c.toBlob(function (blob) {
            if (blob.size > MAX && q > 0.5) return encode(q - 0.1);
            var dt = new DataTransfer();
            dt.items.add(new File([blob], "photo.jpg", { type: "image/jpeg" }));
            input.files = dt.files;
            var opt = document.querySelector('.photo-opt[data-photo="new"]');
            if (!opt) {
              opt = document.createElement("label");
              opt.className = "photo-opt";
              opt.dataset.photo = "new";
              opt.innerHTML = '<input class="visually-hidden" type="radio" name="photo" value="upload"><img class="avatar" alt=""><span class="photo-opt-label">New</span>';
              input.closest(".photo-opt").before(opt);
            }
            var reader = new FileReader(); // a data: URL, as the CSP allows no blob: images
            reader.onload = function () { opt.querySelector("img").src = reader.result; };
            reader.readAsDataURL(blob);
            opt.querySelector("input").checked = true;
          }, "image/jpeg", q);
        };
        encode(0.9);
      }, function () { /* not an image the browser can read: the server says so on Save */ });
    });
    // Picking another photo after a new one: the new one isn't sent.
    document.querySelectorAll('.photo-pick input[type="radio"]').forEach(function (r) {
      r.addEventListener("change", function () {
        if (r.closest('[data-photo="new"]')) return;
        var n = document.querySelector('.photo-opt[data-photo="new"]');
        if (n) { n.remove(); input.value = ""; }
      });
    });
  }

  function setupManuscriptForm() {
    var abs = document.getElementById("sb-abstract");
    var preview = document.getElementById("sb-abstract-preview");
    var tabs = document.querySelector(".sb-tabs");
    if (abs && preview && tabs) {
      var show = function (which) {
        var previewing = which === "preview";
        if (previewing) {
          var text = abs.value.trim();
          preview.style.minHeight = abs.offsetHeight + "px";
          preview.textContent = text || "Nothing to preview yet.";
          preview.classList.toggle("is-empty", !text);
          if (text) texIn(preview);
        }
        abs.hidden = previewing;
        preview.hidden = !previewing;
        tabs.querySelectorAll(".sb-tab").forEach(function (b) {
          b.setAttribute("aria-pressed", String(b.getAttribute("data-tab") === which));
        });
        if (!previewing) abs.focus();
      };
      tabs.hidden = false;
      tabs.addEventListener("click", function (e) {
        var b = e.target.closest(".sb-tab");
        if (b) show(b.getAttribute("data-tab"));
      });
      // Publishing with an empty abstract while previewing: back to Write so the browser can point at it.
      abs.addEventListener("invalid", function () { if (abs.hidden) show("write"); });
    }
    var list = document.querySelector(".sb-authors");
    var add = document.querySelector(".sb-add");
    if (list && add) {
      var refresh = function () {
        var rows = list.querySelectorAll(".sb-author");
        rows.forEach(function (r, i) {
          var input = r.querySelector("input");
          var o = r.querySelector(".sb-orcid"), m = r.querySelector(".sb-email");
          // At least one author, and a name wherever an ORCID iD or email is given.
          input.required = i === 0 || !!(o && o.value.trim()) || !!(m && m.value.trim());
          input.setAttribute("aria-label", "Author " + (i + 1) + " name (required)");
          if (o) o.setAttribute("aria-label", "Author " + (i + 1) + " ORCID iD (recommended)");
          if (m) m.setAttribute("aria-label", "Author " + (i + 1) + " email (recommended)");
          r.querySelector(".sb-remove").hidden = rows.length < 2;
        });
      };
      add.hidden = false;
      add.addEventListener("click", function () {
        var row = list.querySelector(".sb-author").cloneNode(true);
        var input = row.querySelector("input");
        row.querySelectorAll("input").forEach(function (x) { x.value = ""; });
        list.appendChild(row);
        refresh();
        input.focus();
      });
      list.addEventListener("click", function (e) {
        var btn = e.target.closest(".sb-remove");
        if (btn) { btn.closest(".sb-author").remove(); refresh(); }
      });
      // ORCID iDs as people paste them: a link or 16 characters becomes 0000-0000-0000-0000, and
      // a wrong check digit (ISO 7064 11,2, as the server checks) marks the field invalid.
      var orcidOk = function (v) {
        if (!/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(v)) return false;
        var d = v.replace(/-/g, ""), t = 0;
        for (var k = 0; k < 15; k++) t = (t + Number(d[k])) * 2;
        var c = (12 - (t % 11)) % 11;
        return d[15] === (c === 10 ? "X" : String(c));
      };
      var checkOrcid = function (o, tidy) {
        var v = o.value.trim().replace(/^(https?:\/\/)?(www\.)?orcid\.org\//i, "").replace(/\/$/, "").toUpperCase();
        if (/^\d{15}[\dX]$/.test(v)) v = v.replace(/(.{4})(?=.)/g, "$1-");
        if (tidy && v !== o.value) o.value = v;
        o.setCustomValidity(!v || orcidOk(v) ? "" : "Not a valid ORCID iD");
      };
      // Typing an iD: the dashes go in by themselves (0000-0000-0000-0000), so either form works.
      var dashes = function (o, e) {
        var v = o.value;
        if (!/^[\d\sXx-]*$/.test(v) || (e && e.inputType && e.inputType.indexOf("delete") === 0)) return;
        if (o.selectionStart !== v.length) return; // editing in the middle: leave it
        var d = v.replace(/[^\dXx]/g, "").toUpperCase().slice(0, 16);
        var f = (d.match(/.{1,4}/g) || []).join("-");
        if (f !== v) o.value = f;
      };
      list.addEventListener("input", function (e) {
        if (e.target.matches(".sb-orcid")) { dashes(e.target, e); checkOrcid(e.target, false); }
        if (e.target.matches(".sb-orcid, .sb-email")) refresh();
      });
      list.addEventListener("change", function (e) {
        if (e.target.matches(".sb-orcid")) checkOrcid(e.target, true);
      });
      list.querySelectorAll(".sb-orcid").forEach(function (o) { checkOrcid(o, false); });
      refresh();
    }
    var file = document.getElementById("sb-file");
    if (!file) return;
    var drop = file.closest(".sb-drop");
    ["dragenter", "dragover"].forEach(function (t) { drop.addEventListener(t, function () { drop.classList.add("is-over"); }); });
    ["dragleave", "drop"].forEach(function (t) { drop.addEventListener(t, function () { drop.classList.remove("is-over"); }); });
    file.addEventListener("change", function () {
      var f = file.files && file.files[0];
      var name = drop.querySelector(".sb-name");
      if (name) name.textContent = f ? f.name : "Drop a PDF here";
    });
  }

  // First pages ship as inert templates. Swap them synchronously and keep the
  // expanded rows and last filter of each tab when switching back.
  function setupHomeRankings() {
    var box = document.querySelector("#hm-popular");
    if (!box || !box.querySelector(".rank-tabs")) return;
    var lists = new Map(), last = new Map(), request = 0;
    document.querySelectorAll("template[data-rank-href]").forEach(function (t) {
      lists.set(new URL(t.dataset.rankHref, location.href).href, t);
    });
    function remember() {
      var current = box.querySelector(".rank-tabs [aria-current]");
      lists.set(current.href, box);
      last.set(current.dataset.rank, current.href);
      box.querySelectorAll(".rank-tabs a").forEach(function (a) {
        if (last.has(a.dataset.rank)) a.href = last.get(a.dataset.rank);
      });
    }
    remember();
    async function show(link, more) {
      var id = ++request, href = link.href, filter = link.closest(".pills");
      var next = lists.get(href);
      var offset = more && box.querySelectorAll("ol.rows > li").length;
      try {
        if (!next) {
          box.setAttribute("aria-busy", "true");
          var url = new URL(href);
          url.searchParams.set("part", "rankings");
          var response = await fetch(url.pathname + url.search);
          if (!response.ok) throw new Error(response.status);
          next = document.createElement("template");
          next.innerHTML = await response.text();
        }
        if (id !== request) return;
        if (next.content) {
          next = next.content.querySelector("#hm-popular");
          if (!next) throw new Error("Missing ranking");
          next.querySelectorAll(".tex").forEach(texIn);
        }
        box.removeAttribute("aria-busy");
        if (box !== next) box.replaceWith(next);
        box = next;
        remember();
        if (!more) history.replaceState(history.state, "", href);
        var focus = more ? box.querySelectorAll("ol.rows > li .result-title")[offset] : filter && box.querySelector(".pills [aria-current]");
        (focus || box.querySelector(".rank-tabs [aria-current]")).focus({ preventScroll: true });
      } catch (err) {
        if (id === request) location.href = href;
      }
    }
    document.addEventListener("click", function (ev) {
      var a = ev.target.closest && ev.target.closest("#hm-popular a");
      if (!a || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button) return;
      if (a.matches(".hm-more")) {
        var hidden = box.querySelectorAll("ol.rows > li[hidden]");
        if (!hidden.length && !window.fetch) return;
        ev.preventDefault();
        if (!hidden.length) return show(a, true);
        var step = Number(a.dataset.step);
        for (var i = 0; i < hidden.length && i < step; i++) hidden[i].hidden = false;
        if (hidden.length <= step) a.remove();
        if (hidden.length) hidden[0].querySelector("a").focus({ preventScroll: true });
      } else if (a.closest(".rank-nav") && window.fetch && window.history.replaceState) {
        ev.preventDefault();
        show(a);
      }
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey || !ev.target.closest || !ev.target.closest(".rank-tabs")) return;
      var tabs = Array.from(box.querySelectorAll(".rank-tabs a"));
      var i = tabs.indexOf(ev.target);
      if (i < 0) return;
      var next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[ev.key];
      if (next === undefined) return;
      ev.preventDefault();
      var tab = tabs[(next + tabs.length) % tabs.length];
      tab.focus();
      tab.click();
    });
  }

  // Year pages: picking another month (or a page of search results) swaps in that list
  // (?part=papers) instead of reloading the page, so it stays where you are.
  function setupYearPapers() {
    if (!document.querySelector(".year-papers") || !window.fetch || !window.history.pushState) return;
    function show(href, push) {
      var box = document.querySelector(".year-papers");
      var u = new URL(href, location.href);
      u.searchParams.set("part", "papers");
      box.classList.add("loading");
      fetch(u.pathname + u.search).then(function (r) {
        if (!r.ok) throw new Error(r.status);
        return r.text();
      }).then(function (frag) {
        var t = document.createElement("template");
        t.innerHTML = frag.trim();
        var next = t.content.firstElementChild;
        box.replaceWith(next);
        if (push) history.pushState({ yearPapers: true }, "", href);
        var title = next.getAttribute("data-title");
        if (title) document.title = title + document.title.slice(document.title.lastIndexOf(" · "));
        if (next.getBoundingClientRect().top < 0) next.scrollIntoView();
        withTex(function () { next.querySelectorAll(".tex").forEach(texIn); });
      }, function () {
        location.href = href;
      });
    }
    document.addEventListener("click", function (ev) {
      var a = ev.target.closest && ev.target.closest(".year-papers .pills a, .year-papers .pager a");
      if (!a || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button) return;
      ev.preventDefault();
      show(a.href, true);
    });
    window.addEventListener("popstate", function () {
      if (/^\/\d{4}$/.test(location.pathname)) show(location.href, false);
    });
  }

  // Pages without TeX skip KaTeX; a Preview tab loads it on first use (<template id="katex-assets">).
  var texLoading = null;
  function withTex(cb) {
    if (typeof window.renderMathInElement === "function") return cb();
    var t = document.getElementById("katex-assets");
    if (!t) return cb();
    if (!texLoading) {
      texLoading = new Promise(function (done) {
        var nodes = Array.prototype.slice.call(t.content.children);
        (function next() {
          var n = nodes.shift();
          if (!n) return done();
          var el = document.createElement(n.tagName);
          Array.prototype.forEach.call(n.attributes, function (a) { el.setAttribute(a.name, a.value); });
          if (n.tagName === "SCRIPT") { el.onload = next; el.onerror = done; document.head.appendChild(el); }
          else { document.head.appendChild(el); next(); }
        })();
      });
    }
    texLoading.then(cb);
  }

  // Long comments show their first lines (style.css clamps them); this adds "Show more" to the ones
  // that are cut, again when their width changes (a resize, a thread or a tab shown). One that
  // would hide a single line shows whole. `is-open` is whole, for either reason.
  var folds = window.ResizeObserver && new ResizeObserver(function (es) {
    fold(es.filter(function (e) { return e.target.foldWidth !== e.target.clientWidth; }).map(function (e) { return e.target; }));
  });
  function fold(bodies) {
    bodies = bodies.filter(function (b) {
      b.foldWidth = b.clientWidth;
      if (b.classList.contains("is-open") && !b.foldShort) return false; // opened by the reader or a link
      b.classList.remove("is-open");
      return b.clientWidth > 0;
    });
    var cut = bodies.map(function (b) { return b.scrollHeight - b.clientHeight; });
    bodies.forEach(function (b, i) {
      var btn = b.querySelector(":scope > .cm-show");
      b.foldShort = cut[i] < 1.5 * parseFloat(getComputedStyle(b).lineHeight);
      if (b.foldShort) {
        b.classList.add("is-open");
        if (btn) btn.remove();
      } else if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.className = "cm-show";
        btn.textContent = "Show more";
        btn.setAttribute("aria-expanded", "false");
        b.append(btn);
      }
    });
  }
  function openBody(b, open) {
    var btn = b.querySelector(":scope > .cm-show");
    b.foldShort = false;
    b.classList.toggle("is-open", open);
    b.scrollTop = 0;
    if (!btn) return;
    btn.textContent = open ? "Show less" : "Show more";
    btn.setAttribute("aria-expanded", open ? "true" : "false");
  }
  function foldIn(el) {
    if (!folds) return;
    var bodies = Array.prototype.slice.call(el.querySelectorAll(":is(.cm-thread, .scan-card) .cm-body:not(.cm-body-gone), .paper-abstract.cm-body"));
    fold(bodies);
    bodies.forEach(function (b) { folds.observe(b); });
  }
  function setupFolds() {
    document.addEventListener("click", function (e) {
      var btn = e.target.closest && e.target.closest(".cm-show");
      if (!btn) return;
      var b = btn.parentElement;
      openBody(b, !b.classList.contains("is-open"));
      var c = b.closest(".cm, .scan-card, .paper-main");
      if (!b.classList.contains("is-open") && c.getBoundingClientRect().top < (parseFloat(getComputedStyle(c).scrollMarginTop) || 0)) c.scrollIntoView({ block: "start" });
    });
    // Find in page, or Tab to a link, in the hidden part scrolls the box: show it all.
    document.addEventListener("scroll", function (e) {
      var b = e.target;
      if (b.classList && b.classList.contains("cm-body") && !b.classList.contains("is-open") && b.scrollTop > 0) openBody(b, true);
    }, true);
    foldIn(document);
  }

  // Comments (comments.ts), Reddit-like. Pages are cached for everyone, so the server renders the
  // public view: this shows the person's own controls (from /api/me), opens reply and edit boxes,
  // and sends signed-out people to log in when they try to write. The server checks everything.
  function timeAgo(iso) {
    var s = (Date.now() - Date.parse(iso)) / 1000;
    if (!(s >= 0)) return null;
    if (s < 60) return "just now";
    var m = s / 60, h = m / 60, d = h / 24;
    if (m < 60) return Math.floor(m) + "m ago";
    if (h < 24) return Math.floor(h) + "h ago";
    if (d < 30) return Math.floor(d) + "d ago";
    if (d < 365) return Math.floor(d / 30) + "mo ago";
    return Math.floor(d / 365) + "y ago";
  }

  // Bot scans on a paper's page (scans.ts): while a bot is running, fetch the box again every few
  // seconds so its progress and its result show without a reload. When the run ends the page is
  // loaded again for the bot's new comments, unless that would lose something being typed. A review
  // can run for hours (AI Reviewer's limit is 4), so it keeps going that long, less often after a while.
  function setupScans() {
    var sec = document.getElementById("bot-scans");
    if (!sec || !window.fetch || !sec.replaceWith) return;
    var url = sec.getAttribute("data-url");
    var start = Date.now();
    var until = start + 5 * 3600000;
    var timer = null;
    function plan() {
      if (timer || document.hidden || Date.now() > until || !sec.querySelector('.scan[data-state="running"]')) return;
      timer = setTimeout(refresh, Date.now() - start < 10 * 60000 ? 4000 : 15000);
    }
    // Show the box as it is now. With the same rows as before only the parts that changed are
    // swapped, so the spinner keeps turning and nothing else on the page moves.
    function show(next) {
      var was = sec.querySelectorAll(".scan");
      var now = next.querySelectorAll(".scan");
      var same = was.length === now.length && Array.prototype.every.call(was, function (row, i) {
        return row.getAttribute("data-state") === now[i].getAttribute("data-state") && row.children.length === now[i].children.length &&
          row.querySelector(".scan-bot").href === now[i].querySelector(".scan-bot").href;
      });
      if (!same) {
        sec.replaceWith(next);
        sec = next;
        return;
      }
      was.forEach(function (row, i) {
        var parts = Array.prototype.slice.call(now[i].children);
        Array.prototype.slice.call(row.children).forEach(function (el, k) {
          if (el.outerHTML !== parts[k].outerHTML) el.replaceWith(parts[k]);
        });
      });
    }
    function refresh() {
      // Not while someone is reading a row's comments: the new box would close them.
      if (sec.querySelector(".scan-comments:not([hidden])")) { timer = null; timer = setTimeout(refresh, 4000); return; }
      fetch(url, { credentials: "same-origin", cache: "no-store" })
        .then(function (r) { return r.ok ? r.text() : ""; })
        .then(function (text) {
          var box = document.createElement("div");
          box.innerHTML = text;
          var next = box.firstElementChild;
          if (!next || next.id !== "bot-scans") return;
          show(next);
          if (sec.querySelector('.scan[data-state="running"]')) return;
          var typing = Array.prototype.some.call(document.querySelectorAll("textarea, input[type=text]"), function (el) { return !!el.value; });
          if (!typing) location.reload(); // a page with a run in progress is never cached, so this is fresh
          else loadBell();
        })
        .catch(function () {})
        .then(function () { timer = null; plan(); });
    }
    document.addEventListener("visibilitychange", plan);
    plan();
    // The page is cached for everyone: someone with bots, or who asked for a review, gets the box as it is for them.
    document.addEventListener("oc-my-bots", function () {
      fetch(url + location.search, { credentials: "same-origin", cache: "no-store" })
        .then(function (r) { return r.ok ? r.text() : ""; })
        .then(function (text) {
          var box = document.createElement("div");
          box.innerHTML = text;
          var next = box.firstElementChild;
          if (next && next.id === "bot-scans" && !sec.querySelector(".scan-comments:not([hidden])")) show(next);
        }).catch(function () { /* the box stays as it was */ });
    });

    // A count in a row ("left 6 comments", "Received 2 comments") opens those comments as cards
    // under the row, fetched once. Delegated from the document: the box itself is replaced during a run.
    document.addEventListener("click", function (e) {
      var tg = e.target.closest && e.target.closest("#bot-scans .scan-toggle");
      if (!tg || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      var row = tg.closest(".scan");
      var kind = tg.getAttribute("data-opens");
      var panel = row && row.querySelector('.scan-comments[data-kind="' + kind + '"]');
      if (!panel) return;
      e.preventDefault();
      var open = panel.hidden;
      panel.hidden = !open;
      row.querySelectorAll('.scan-toggle[data-opens="' + kind + '"]').forEach(function (x) { x.setAttribute("aria-expanded", open ? "true" : "false"); });
      if (!open || panel.getAttribute("data-loaded")) return;
      panel.setAttribute("data-loaded", "1");
      panel.classList.add("is-loading");
      panel.textContent = "Loading…";
      fetch(panel.getAttribute("data-url"), { credentials: "same-origin", cache: "no-store" })
        .then(function (r) { return r.ok ? r.text() : Promise.reject(); })
        .then(function (text) {
          panel.classList.remove("is-loading");
          panel.innerHTML = text;
          withTex(function () { texIn(panel); foldIn(panel); });
        })
        .catch(function () { location.assign(tg.href); });
    });
    // The arrows on those cards: as in the discussion (setupComments), with the score they answer.
    document.addEventListener("submit", function (e) {
      var form = e.target;
      if (!form.matches || !form.matches("#bot-scans .cm-vote") || !e.submitter) return;
      var next = "/comments/" + form.closest("[data-comment]").getAttribute("data-comment");
      if (!/(?:^|;\s*)oc_login=/.test(document.cookie)) {
        e.preventDefault();
        if (!(window.ocLogin && window.ocLogin("Log in or create an account to vote", next))) location.assign("/account?next=" + encodeURIComponent(next));
        return;
      }
      if (!window.URLSearchParams) return;
      e.preventDefault();
      fetch(form.action, { method: "POST", credentials: "same-origin", headers: { accept: "application/json" }, body: new URLSearchParams({ vote: e.submitter.value }) })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d && d.error === "signin") return location.assign("/account?next=" + encodeURIComponent(next));
          if (!d || typeof d.score !== "number") return;
          form.querySelector(".cm-score").textContent = d.score;
          form.classList.toggle("is-up", d.vote > 0);
          form.classList.toggle("is-down", d.vote < 0);
          form.querySelector(".cm-up").setAttribute("aria-pressed", d.vote > 0 ? "true" : "false");
          form.querySelector(".cm-down").setAttribute("aria-pressed", d.vote < 0 ? "true" : "false");
        }, function () { /* leave it as it was */ });
    });
  }

  // A toast: what just happened, and Undo if there is something to undo.
  var loadBell = function () { /* signed out */ }; // asks again what is unread (setupNotifications)
  var toastEl = null, toastTimer = 0;
  function toast(text, undo) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = "toast";
      toastEl.setAttribute("role", "status");
      document.body.appendChild(toastEl);
    }
    clearTimeout(toastTimer);
    toastEl.hidden = true;
    toastEl.textContent = "";
    toastEl.appendChild(document.createElement("span")).textContent = text;
    if (undo) {
      var b = toastEl.appendChild(document.createElement("button"));
      b.type = "button";
      b.textContent = "Undo";
      b.addEventListener("click", function () { toastEl.hidden = true; undo(); });
    }
    void toastEl.offsetWidth; // so the animation runs again
    toastEl.hidden = false;
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 5000);
  }

  // The bell, the Follow buttons and /notifications (notifications.ts). Pages are cached for everyone,
  // so the server renders every Follow as not followed; this shows the person's own state, and does
  // the forms' POSTs in place. Signed out, Follow opens the log-in pop-up and is done on the way back.
  // A settings form that is saved as it is changed: <form data-autosave="notifications"> (account.ts)
  // goes to its action, which answers with ?saved=notifications. If it can't be saved, it goes back to how it was.
  function setupAutosave() {
    document.querySelectorAll("form[data-autosave]").forEach(function (form) {
      var fields = [].slice.call(form.elements);
      var state = function () { return fields.map(function (el) { return el.type === "checkbox" ? el.checked : el.value; }); };
      var kept = state(), busy = false, again = false;
      function save() {
        if (busy) { again = true; return; } // one at a time, so the last change is what stays
        busy = true;
        again = false;
        var now = state();
        // (form.action would be its field of that name.)
        fetch(form.getAttribute("action"), { method: "POST", credentials: "same-origin", body: new URLSearchParams(new FormData(form)) })
          .then(function (r) {
            if (!r.ok || new URL(r.url).searchParams.get("saved") !== form.getAttribute("data-autosave")) throw new Error("not saved");
            kept = now;
            if (!again) toast("Saved");
          })
          .catch(function () {
            again = false;
            fields.forEach(function (el, i) { if (el.type === "checkbox") el.checked = kept[i]; else el.value = kept[i]; });
            toast("Couldn’t save that. Try again.");
          })
          .then(function () { busy = false; if (again) save(); });
      }
      form.addEventListener("change", save);
      form.addEventListener("submit", function (e) { e.preventDefault(); save(); });
    });
  }

  function setupNotifications() {
    var bell = document.querySelector(".nav-bell");
    if (!bell || !window.fetch || !window.URLSearchParams) return;
    var sec = document.getElementById("comments");
    var target = sec && sec.getAttribute("data-target");
    var PENDING = "oc_follow";
    var signedIn = !!loginInfo();
    var ignore = function () { /* leave it as it was */ };
    function remember(f) { try { f.at = Date.now(); sessionStorage.setItem(PENDING, JSON.stringify(f)); } catch (x) { /* they follow it themselves, once back */ } }

    function setButton(form, on) {
      var b = form.querySelector("button"), s = b.querySelector("span");
      b.value = on ? "0" : "1";
      b.setAttribute("aria-pressed", on ? "true" : "false");
      var tip = b.getAttribute("data-tip").replace(/^\w+/, on ? "Unfollow" : "Follow");
      b.setAttribute("data-tip", tip);
      if (b.hasAttribute("aria-label")) b.setAttribute("aria-label", tip);
      if (s) s.textContent = on ? "Following" : "Follow";
    }
    var HINTED = "oc_email_hint";
    function hinted() { try { return !!localStorage.getItem(HINTED); } catch (x) { return false; } }
    function show(d) {
      bell.querySelector(".bell-count").textContent = d.unread ? (d.unread > 99 ? "99+" : d.unread) : "";
      bell.querySelector("summary").setAttribute("aria-label", "Notifications" + (d.unread ? ", " + d.unread + " unread" : ""));
      // No address to email: a red dot, until the panel (which says how to add one) has been opened.
      if ("unread" in d) bell.classList.toggle("no-email", !!d.noEmail && !hinted());
      if (!target || !d.posts) return;
      document.querySelectorAll("form.follow-form").forEach(function (f) {
        var post = f.elements.post && f.elements.post.value;
        setButton(f, post && post in d.posts ? d.posts[post] : d.following);
      });
    }
    function times(root) {
      root.querySelectorAll(".nt time").forEach(function (t) {
        var rel = timeAgo(t.getAttribute("datetime"));
        if (!rel) return;
        t.title = new Date(t.getAttribute("datetime")).toLocaleString();
        t.textContent = rel;
      });
    }
    function tex(root) {
      if (/\$|\\\(|\\\[/.test(root.textContent)) withTex(function () { root.querySelectorAll(".tex").forEach(texIn); });
    }
    function loadPanel() {
      var p = bell.querySelector(".nt-panel");
      return fetch("/notifications/panel", { credentials: "same-origin" }).then(function (r) {
        if (!r.ok) return location.assign("/notifications");
        return r.text().then(function (t) {
          var inside = p.contains(document.activeElement);
          p.innerHTML = t;
          times(p);
          tex(p);
          if (inside) p.querySelector(".nt-foot").focus({ preventScroll: true });
        });
      });
    }
    // The list as it is now, after something on it changed.
    function refresh() {
      var list = document.getElementById("notifications");
      var panel = bell.open ? loadPanel() : null;
      if (!list) return Promise.resolve(panel);
      return fetch(location.href, { credentials: "same-origin" }).then(function (r) { return r.text(); }).then(function (t) {
        var next = new DOMParser().parseFromString(t, "text/html").getElementById("notifications");
        if (!next) return;
        // Keep the keyboard where it was: the same button, or what is left in its row.
        var inside = list.contains(document.activeElement);
        var at = inside && document.activeElement.closest("li");
        var i = at ? Array.prototype.indexOf.call(list.querySelectorAll("li"), at) : -1;
        list.replaceWith(next);
        times(next);
        tex(next);
        var row = i >= 0 && (next.querySelectorAll("li")[i] || next.querySelector("li:last-child"));
        var el = row && (row.querySelector(".follow-form button") || row.querySelector("a"));
        if (!el && inside) { el = next.querySelector("h1"); el.tabIndex = -1; }
        if (el) el.focus({ preventScroll: true });
      }).catch(ignore);
    }
    function post(path, fields) {
      return fetch(path, { method: "POST", credentials: "same-origin", headers: { accept: "application/json" }, body: new URLSearchParams(fields) })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d.error === "signin") { location.assign("/account?next=" + encodeURIComponent(location.pathname + location.search)); throw new Error("signin"); }
          if (d.error) throw new Error(d.error);
          show(d);
          if (path === "/notifications/follow" && repaint(fields, d)) return d;
          return refresh().then(function () { return d; });
        });
    }
    function failed(e) { if (e.message !== "signin") toast("Couldn’t do that. Try again."); }
    // On the Following tab a row stays when it is unfollowed, so it can be followed again and the
    // rows under it don't move. Elsewhere on the page the list is drawn again.
    function repaint(fields, d) {
      if (new URLSearchParams(location.search).get("show") !== "following") return false;
      document.querySelectorAll("#notifications .follow-form").forEach(function (f) {
        var p = f.elements.post ? f.elements.post.value : "";
        if (f.elements.target.value === fields.target && p === fields.post) setButton(f, p && p in d.posts ? d.posts[p] : d.following);
      });
      return true;
    }
    function follow(f) { // f: {target, post, on, what}
      return post("/notifications/follow", { target: f.target, post: f.post, on: f.on }).then(function (d) {
        toast((f.on === "1" ? "Following " : "Unfollowed ") + f.what, function () {
          post("/notifications/follow", { target: f.target, post: f.post, on: d.was === null ? "" : d.was }).catch(failed);
        });
      }, function (e) {
        if (e.message === "signin" && f.on === "1") remember(f); // the log-in had expired
        throw e;
      });
    }

    // The second click of a double click would undo the first.
    document.addEventListener("click", function (e) {
      if (e.detail > 1 && e.target.closest && e.target.closest(".follow-form button, .read-form button")) e.preventDefault();
    });
    document.addEventListener("submit", function (e) {
      var form = e.target;
      if (!form.matches || !form.matches(".follow-form, .read-form")) return;
      e.preventDefault();
      if (form.hasAttribute("data-busy")) return; // a second click, before the first is answered
      form.setAttribute("data-busy", "");
      var done = function () { form.removeAttribute("data-busy"); };
      if (form.matches(".read-form")) {
        var all = !!form.elements.all;
        post("/notifications/read", all ? { all: "1" } : { id: form.elements.id.value }).then(function (d) {
          if (all) toast("All marked as read", function () { post("/notifications/unread", { at: d.at }).catch(failed); });
        }).catch(failed).then(done);
        return;
      }
      var b = form.querySelector("button");
      var f = {
        target: form.elements.target.value,
        post: form.elements.post ? form.elements.post.value : "",
        on: b.value,
        what: b.getAttribute("data-tip").replace(/^\w+ /, ""),
      };
      if (signedIn) { follow(f).catch(failed).then(done); return; }
      done();
      var next = f.post ? "/comments/" + f.post : "/" + f.target;
      remember(f);
      if (!(window.ocLogin && window.ocLogin("Log in or create an account to follow " + f.what, next, "Log in with Google to get email notifications too."))) location.assign("/account?next=" + encodeURIComponent(next));
    });
    var dlg = document.getElementById("login-dialog");
    if (dlg) dlg.addEventListener("close", function () { try { sessionStorage.removeItem(PENDING); } catch (x) { /* none */ } });

    if (!signedIn) return;
    bell.hidden = false;
    bell.addEventListener("toggle", function () {
      if (!bell.open) return;
      loadPanel();
      if (bell.classList.contains("no-email")) {
        bell.classList.remove("no-email");
        try { localStorage.setItem(HINTED, "1"); } catch (x) { /* it shows again next time */ }
      }
    });
    document.addEventListener("click", function (e) { if (bell.open && !bell.contains(e.target) && !(toastEl && toastEl.contains(e.target))) bell.open = false; });
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || !bell.open) return;
      bell.open = false;
      bell.querySelector("summary").focus();
    });
    var list = document.getElementById("notifications");
    if (list) times(list);

    // The page shows how a scan the person asked for ended: the bell needn't say it too.
    function shows(scan) {
      var bot = document.querySelector('#bot-scans .scan-bot[href="/u/' + scan.bot + '"]');
      var row = bot && bot.closest(".scan");
      return !!row && (scan.state === "done" ? row.getAttribute("data-state") === "current" : !!row.querySelector(".scan-note:not(.scan-refused)"));
    }
    // What is unread about this paper is read once the person has seen it: a comment when its first
    // line has been on screen (an Issue's, for a change to it), news of the paper itself when its
    // page is. `news` pairs each notification's comment (0: the paper itself) with the one that shows it.
    var watched = {}, shownBy = {}, sawQueue = [], sawTimer = 0, io = null;
    function sendSaw() {
      var ids = sawQueue.splice(0);
      if (!ids.length) return;
      fetch("/notifications/read", { method: "POST", credentials: "same-origin", headers: { accept: "application/json" }, body: new URLSearchParams({ target: target, seen: ids.join(",") }) })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!d || d.error) return;
          show(d);
          if (bell.open) loadPanel();
        })
        .catch(ignore);
    }
    function saw(ids) {
      sawQueue = sawQueue.concat(ids);
      clearTimeout(sawTimer);
      sawTimer = setTimeout(sendSaw, 600);
    }
    function watch(news) {
      (news || []).forEach(function (n) {
        var key = n[0] + ":" + n[1];
        if (watched[key]) return;
        if (document.hidden) { unseen = true; return; }
        if (!n[1]) { watched[key] = 1; return saw([n[0]]); }
        var el = document.getElementById("comment-" + n[1]);
        var head = el && el.querySelector(":scope > .cm-content > .cm-head");
        if (!head || !window.IntersectionObserver) return;
        watched[key] = 1;
        if (shownBy[n[1]]) return void shownBy[n[1]].push(n[0]);
        shownBy[n[1]] = [n[0]];
        if (!io) {
          var nav = document.getElementById("topNavbar");
          io = new IntersectionObserver(function (es) {
            es.forEach(function (e) {
              if (!e.isIntersecting) return;
              var id = e.target.parentElement.parentElement.id.slice(8), ids = shownBy[id] || [];
              io.unobserve(e.target);
              delete shownBy[id];
              // In a tab nobody is looking at: when they come back.
              if (document.hidden) { ids.forEach(function (c) { delete watched[c + ":" + id]; }); unseen = true; return; }
              saw(ids);
            });
          }, { threshold: 1, rootMargin: "-" + (nav ? nav.offsetHeight : 0) + "px 0px 0px 0px" });
        }
        io.observe(head);
      });
    }
    var asked = 0, unseen = false;
    function load() {
      asked = Date.now();
      return fetch("/notifications/state" + (target ? "?on=" + encodeURIComponent(target) : ""), { credentials: "same-origin" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!d) return;
          var seen = (d.scans || []).filter(shows);
          unseen = document.hidden && seen.length > 0;
          watch(d.news);
          if (unseen || !seen.length) return show(d);
          return Promise.all(seen.map(function (s) { return post("/notifications/read", { target: target, bot: s.bot }); })).catch(function () { show(d); });
        }).catch(function () { /* no count */ });
    }
    loadBell = load;
    // Posting a comment followed its conversation (?followed=1, comments.ts).
    var here = new URL(location.href);
    var posted = here.searchParams.has("followed") && /^#comment-\d+$/.test(location.hash) && document.getElementById(location.hash.slice(1));
    if (here.searchParams.has("followed") && window.history.replaceState) {
      here.searchParams.delete("followed");
      history.replaceState(null, "", here.pathname + here.search + here.hash);
    }
    load().then(function () {
      if (posted) {
        var top = posted;
        while (top.parentElement.closest(".cm")) top = top.parentElement.closest(".cm");
        var id = top.id.replace("comment-", "");
        toast("Following this conversation", function () { post("/notifications/follow", { target: target, post: id, on: "0" }).catch(failed); });
      }
      // Follow, pressed before logging in.
      var f = null;
      try { f = JSON.parse(sessionStorage.getItem(PENDING)); sessionStorage.removeItem(PENDING); } catch (x) { /* none */ }
      if (f && f.target === target && Date.now() - f.at < 15 * 60000) follow(f).catch(failed);
    });
    document.addEventListener("visibilitychange", function () { if (!document.hidden && (unseen || Date.now() - asked > 60000)) load(); });
    // Back to a page the browser kept as it was: what was unread then may not be now.
    window.addEventListener("pageshow", function (e) { if (e.persisted) { load(); refresh(); } });
  }

  function setupComments() {
    var sec = document.getElementById("comments");
    if (!sec) return;
    var signedIn = /(?:^|;\s*)oc_login=/.test(document.cookie);
    var loginHeading = sec.getAttribute("data-login-heading");
    var tpl = document.getElementById("cm-reply-template");
    // A comment's text before TeX is typeset: the box opened by Edit starts from it. A mention
    // shows a name; its text as written is in data-raw.
    var raw = {}, rawTitle = {};
    sec.querySelectorAll(".cm").forEach(function (c) {
      var b = c.querySelector(":scope > .cm-content > .cm-body");
      if (b) {
        var copy = b.cloneNode(true);
        copy.querySelectorAll("[data-raw]").forEach(function (m) { m.replaceWith(m.getAttribute("data-raw")); });
        raw[c.id] = copy.textContent;
      }
      var h = c.querySelector(":scope > .cm-content > .cm-post-title > .cm-post-text");
      if (h) rawTitle[c.id] = h.textContent;
    });
    sec.querySelectorAll(".cm-time time").forEach(function (t) {
      var rel = timeAgo(t.getAttribute("datetime"));
      if (!rel) return;
      t.title = new Date(t.getAttribute("datetime")).toLocaleString();
      t.textContent = rel;
    });
    // ?comment=<code> only made the redirect skip the cache; keep the address clean.
    if (/[?&]comment=/.test(location.search) && window.history.replaceState) {
      var u = new URL(location.href);
      u.searchParams.delete("comment");
      history.replaceState(null, "", u.pathname + u.search + u.hash);
    }

    // @mentions. Typing "@" lists the paper's authors and commenters; more letters search everyone
    // by name (/api/people). Picking one writes @<handle>, which the page shows as the name.
    var target = sec.getAttribute("data-target");
    var known = {}; // handle -> {name, bot, author}: for Preview
    sec.querySelectorAll(".cm-mention[data-raw]").forEach(function (m) {
      var a = m.querySelector("a");
      known[m.getAttribute("data-raw").slice(1)] = {
        name: a.textContent.replace(/^@/, ""),
        bot: !!m.querySelector(".cm-flair-bot"),
        author: !!m.querySelector(".cm-flair-author"),
      };
    });
    var MENTION_RE = /(^|[^\w.%+\-@/])@([a-z2-7]{12}|bot-[a-z0-9][a-z0-9-]{0,39})(?![\w-])/g;
    function flair(cls, text, title) {
      var f = document.createElement("span");
      f.className = "cm-flair " + cls;
      f.textContent = text;
      if (title) f.title = title;
      return f;
    }
    function mentionEl(handle, p) {
      var m = document.createElement("span");
      m.className = "cm-mention";
      var a = document.createElement("a");
      a.href = "/u/" + handle;
      a.textContent = "@" + p.name;
      m.appendChild(a);
      if (p.bot) m.appendChild(flair("cm-flair-bot", "Bot"));
      if (p.author) m.appendChild(flair("cm-flair-author", "Author", "An author of this paper"));
      return m;
    }
    // Preview: the text, with mentions of people picked here (or already on the page) as names.
    function previewText(el, text) {
      el.textContent = "";
      var last = 0;
      text.replace(MENTION_RE, function (all, pre, handle, i) {
        if (!known[handle]) return all;
        var at = i + pre.length;
        el.appendChild(document.createTextNode(text.slice(last, at)));
        el.appendChild(mentionEl(handle, known[handle]));
        last = at + 1 + handle.length;
        return all;
      });
      el.appendChild(document.createTextNode(text.slice(last)));
    }
    // query -> a promise of its results, for this page view. Each answer's photos start loading
    // as it arrives, so they are there when the menu shows; the list for "@" alone is fetched as
    // soon as a box is opened.
    var found = {};
    function people(q) {
      if (!found[q]) {
        found[q] = fetch("/api/people?" + new URLSearchParams({ q: q, on: target }))
          .then(function (r) { return r.ok ? r.json() : { results: [] }; })
          .then(function (j) {
            var rs = j.results || [];
            rs.forEach(function (p) { if (p.avatar) new Image().src = p.avatar; });
            return rs;
          })
          .catch(function () { delete found[q]; return []; });
      }
      return found[q];
    }
    function suggest(form, box, changed) {
      var list = document.createElement("ul");
      list.className = "cm-suggest";
      list.setAttribute("role", "listbox");
      list.hidden = true;
      box.after(list);
      var items = [], active = 0, at = -1, timer = 0, asked = "";
      var close = function () { list.hidden = true; items = []; at = -1; };
      var mark = function (i) {
        active = i;
        list.querySelectorAll(".cm-suggest-item").forEach(function (li, j) { li.setAttribute("aria-selected", String(j === i)); });
      };
      var pick = function (p) {
        var end = box.selectionEnd;
        var before = box.value.slice(0, at) + "@" + p.handle + " ";
        box.value = before + box.value.slice(end).replace(/^ /, "");
        box.setSelectionRange(before.length, before.length);
        known[p.handle] = { name: p.name, bot: p.bot, author: !!p.author };
        close();
        box.focus();
        changed();
      };
      var show = function (results) {
        items = results;
        list.textContent = "";
        if (!results.length) { list.hidden = true; return; }
        results.forEach(function (p, i) {
          var li = document.createElement("li");
          li.className = "cm-suggest-item";
          li.setAttribute("role", "option");
          li.appendChild(avatarEl(p.name, p.avatar));
          var who = document.createElement("span");
          who.className = "cm-suggest-who";
          var name = document.createElement("span");
          name.className = "cm-suggest-name";
          name.textContent = p.name;
          who.appendChild(name);
          if (p.bot) who.appendChild(flair("cm-flair-bot", "Bot"));
          if (p.author) who.appendChild(flair("cm-flair-author", "Author", "An author of this paper"));
          var detail = [p.detail, p.papers ? p.papers + (p.papers === 1 ? " paper" : " papers") : ""].filter(Boolean).join(" · ");
          if (detail) {
            var d = document.createElement("span");
            d.className = "cm-suggest-detail";
            d.textContent = detail;
            who.appendChild(d);
          }
          li.appendChild(who);
          li.addEventListener("mousedown", function (e) { e.preventDefault(); pick(p); });
          li.addEventListener("mousemove", function () { if (active !== i) mark(i); });
          list.appendChild(li);
        });
        list.hidden = false;
        mark(0);
      };
      var look = function () {
        var m = /(^|[^\w.%+\-@/])@([^\s@]{0,30}(?: [^\s@]{1,30}){0,2})$/.exec(box.value.slice(0, box.selectionEnd));
        if (!m || box.selectionStart !== box.selectionEnd) { close(); return; }
        at = m.index + m[1].length;
        var q = m[2];
        asked = q;
        var answer = function (rs) { if (asked === q && at >= 0) show(rs); };
        clearTimeout(timer);
        if (found[q] || !q) people(q).then(answer);
        else timer = setTimeout(function () { people(q).then(answer); }, 150);
      };
      box.addEventListener("focus", function () { people(""); });
      box.addEventListener("input", look);
      box.addEventListener("click", look);
      box.addEventListener("blur", close);
      box.addEventListener("keydown", function (e) {
        if (list.hidden || !items.length) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          mark((active + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length);
        } else if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          pick(items[active]);
        } else if (e.key === "Escape") {
          e.preventDefault();
          close();
        }
      });
    }

    // A comment box: grows with its text; Preview typesets it; Comment is off while it's empty.
    function wire(form, o) {
      var box = form.querySelector("textarea");
      var preview = form.querySelector(".cm-preview");
      var toggle = form.querySelector("[data-preview]");
      var submit = form.querySelector(".cm-submit");
      // A post needs a title: the box at the top, and the edit box of a titled post.
      var title = form.querySelector(".cm-title-input");
      var sw = form.querySelector('.cm-issue-switch input');
      var kindOf = function () { return sw && sw.checked ? "issue" : "comment"; };
      // An Issue needs a severity, and may be posted already closed: these show (and are sent)
      // only while the Issue switch is on.
      var sev = form.querySelector(".cm-severity");
      var syncSeverity = function () {
        if (!sev) return;
        sev.hidden = kindOf() !== "issue";
        sev.querySelectorAll("input").forEach(function (x) { x.disabled = sev.hidden; });
        sw.parentNode.classList.toggle("is-on", sw.checked);
      };
      var grow = function () {
        box.style.height = "auto";
        box.style.height = box.scrollHeight + 2 + "px";
        submit.disabled = (box.required && !box.value.trim()) || !!(title && title.required && !title.value.trim()) ||
          !!(sev && !sev.hidden && !sev.querySelector('input[name="severity"]:checked'));
      };
      if (title) title.addEventListener("input", grow);
      if (sev) sev.querySelectorAll("input").forEach(function (x) { x.addEventListener("change", grow); });
      syncSeverity();
      if (sw) sw.addEventListener("change", function () {
        syncSeverity();
        box.placeholder = sw.checked ? "What’s wrong, where in the paper, and why it matters" : "Add a comment";
        grow();
      });
      var write = function () {
        preview.hidden = true;
        box.hidden = false;
        toggle.setAttribute("aria-pressed", "false");
        toggle.textContent = "Preview";
      };
      box.addEventListener("input", grow);
      box.addEventListener("invalid", write);
      suggest(form, box, grow);
      toggle.addEventListener("click", function () {
        if (!box.hidden) {
          preview.style.minHeight = box.offsetHeight + "px";
          previewText(preview, box.value.trim());
          box.hidden = true;
          preview.hidden = false;
          toggle.setAttribute("aria-pressed", "true");
          toggle.textContent = "Write";
          withTex(function () { texIn(preview); });
        } else {
          write();
          box.focus();
        }
      });
      form.querySelector(".cm-cancel").addEventListener("click", function () {
        write();
        o.cancel();
      });
      form.addEventListener("submit", function () { submit.disabled = true; });
      grow();
      return { box: box, grow: grow };
    }

    // The box at the top: a one-line pill until it's used. Signed out, using it goes to log in.
    var top = sec.querySelector(".cm-section > .cm-composer");
    if (top) {
      var t = wire(top, {
        cancel: function () {
          t.box.value = "";
          top.reset();
          top.querySelector('input[name="kind"]').dispatchEvent(new Event("change"));
          t.box.blur();
          top.classList.add("is-collapsed");
        },
      });
      top.classList.add("is-collapsed");
      if (!signedIn) {
        t.box.readOnly = true;
        // The log-in pop-up when the page has one (Reply links open it through data-login).
        // Without it, the log-in page; either way, back to these comments afterwards.
        var go = function (e) {
          e.preventDefault();
          var next = location.pathname + location.search + "#comments";
          if (!(window.ocLogin && window.ocLogin(loginHeading, next))) location.assign("/account?next=" + encodeURIComponent(next));
        };
        t.box.addEventListener("click", go);
        t.box.addEventListener("keydown", function (e) { if (e.key !== "Tab") go(e); });
      } else {
        // Opening the box starts at the title.
        var expand = function () {
          if (!top.classList.contains("is-collapsed")) return;
          top.classList.remove("is-collapsed");
          var ti = top.querySelector(".cm-title-input");
          if (ti && !ti.value) ti.focus();
        };
        ["focus", "click", "input"].forEach(function (ev) { t.box.addEventListener(ev, expand); });
      }
    }

    // A reply or edit box under a comment, cloned from the template.
    function openBox(c, kind) {
      var open = c.querySelector(":scope > .cm-content > .cm-composer");
      if (open) {
        if (open.getAttribute("data-kind") === kind) { open.querySelector("textarea").focus(); return; }
        open.querySelector(".cm-cancel").click();
      }
      var form = tpl.content.firstElementChild.cloneNode(true);
      form.setAttribute("data-kind", kind);
      var id = c.id.replace("comment-", "");
      var body = c.querySelector(":scope > .cm-content > .cm-body");
      var box = form.querySelector("textarea");
      if (kind === "edit") {
        form.action = "/comments/" + id + "/edit";
        form.querySelector('input[name="reply_to"]').remove();
        form.querySelector(".cm-submit").textContent = "Save";
        form.querySelector(".cm-as").remove();
        box.value = raw[c.id] || "";
        box.setAttribute("aria-label", "Edit comment");
        // A post's title, Issue switch and severity can be changed too: all are copied from the box at the top.
        // A post from before titles may stay without one.
        var first = sec.querySelector(".cm-section > .cm-composer");
        if (c.hasAttribute("data-kind") && first) {
          var ks = first.querySelector(".cm-labels").cloneNode(true);
          ks.querySelector(".cm-state").remove(); // changed with the toggle in the Issue's line
          ks.querySelector(".cm-issue-switch input").checked = c.getAttribute("data-kind") === "issue";
          ks.querySelectorAll('input[name="severity"]').forEach(function (x) { x.checked = x.value === c.getAttribute("data-severity"); });
          var sl = ks.querySelector(".cm-severity-label");
          sl.id = "sev-" + id;
          ks.querySelector(".cm-seg").setAttribute("aria-labelledby", sl.id);
          var ti = first.querySelector(".cm-title-input").cloneNode(true);
          ti.value = rawTitle[c.id] || "";
          ti.required = rawTitle[c.id] !== undefined;
          box.before(ti);
          form.querySelector(".cm-bar").before(ks);
        }
        body.hidden = true;
        body.after(form);
      } else {
        form.querySelector('input[name="reply_to"]').value = id;
        box.placeholder = "Add a reply";
        box.setAttribute("aria-label", "Add a reply");
        c.querySelector(":scope > .cm-content > .cm-actions").after(form);
      }
      var w = wire(form, {
        cancel: function () {
          form.remove();
          body.hidden = false;
        },
      });
      w.box.focus();
      w.box.setSelectionRange(w.box.value.length, w.box.value.length);
    }

    // An Issue's toggle asks first, in a small pop-up under it: the change, that everyone sees it
    // (it adds a line to the thread), Cancel or do it. Reasons go in replies.
    var CONFIRM = {
      closed: ["Close this issue?", "Close issue"],
      open: ["Reopen this issue?", "Reopen"],
    };
    function closeConfirm() {
      sec.querySelectorAll(".cm-confirm").forEach(function (f) { f.remove(); });
      sec.querySelectorAll(".cm-st-seg .is-pending").forEach(function (b) { b.classList.remove("is-pending"); });
    }
    function confirmStatus(c, el) {
      closeConfirm();
      var to = el.getAttribute("data-to");
      var t = CONFIRM[to];
      if (!t) return;
      var f = document.createElement("form");
      f.className = "cm-confirm";
      f.method = "post";
      f.action = "/comments/" + c.id.slice(8) + "/status";
      f.setAttribute("role", "dialog");
      f.setAttribute("aria-label", t[0]);
      f.innerHTML = '<input type="hidden"><p class="cm-confirm-q"></p><p class="cm-confirm-note">Everyone will see this change in the thread.</p>' +
        '<div class="cm-confirm-bar"><button type="button" class="cm-cancel">Cancel</button><button type="submit" class="cm-submit"></button></div>';
      var h = f.querySelector("input");
      h.name = "state";
      h.value = to;
      f.querySelector(".cm-confirm-q").textContent = t[0];
      f.querySelector(".cm-submit").textContent = t[1];
      f.querySelector(".cm-cancel").addEventListener("click", function () { closeConfirm(); el.focus(); });
      f.addEventListener("keydown", function (e) { if (e.key === "Escape") { closeConfirm(); el.focus(); } });
      el.classList.add("is-pending");
      el.closest(".cm-st-ctl").append(f);
      f.querySelector(".cm-submit").focus();
    }

    // Copy link; on phones and tablets, the share sheet instead.
    var sheet = !!navigator.share && window.matchMedia("(pointer: coarse)").matches;
    if (sheet) sec.querySelectorAll("[data-share] span").forEach(function (s) { s.textContent = "Share"; });

    sec.addEventListener("click", function (e) {
      var el = e.target.closest("[data-reply], [data-share], [data-edit], [data-status], .cm-line, .cm-expand");
      if (!el) return;
      var c = el.closest(".cm");
      if (el.matches(".cm-line, .cm-expand")) {
        var folded = c.classList.toggle("is-collapsed");
        c.querySelector(".cm-expand").hidden = !folded;
      } else if (el.matches("[data-share]")) {
        var url = location.origin + "/comments/" + c.id.slice(8);
        var label = el.querySelector("span");
        if (sheet) navigator.share({ url: url }).catch(function () { /* closed */ });
        else if (navigator.clipboard) navigator.clipboard.writeText(url).then(function () {
          label.textContent = "Copied";
          setTimeout(function () { label.textContent = "Copy link"; }, 1500);
        });
      } else if (signedIn) {
        e.preventDefault();
        var menu = el.closest("details");
        if (menu) menu.open = false;
        if (el.matches("[data-status]")) {
          if (el.getAttribute("aria-pressed") !== "true") confirmStatus(c, el);
        } else openBox(c, el.matches("[data-edit]") ? "edit" : "reply");
      }
    });
    document.addEventListener("click", function (e) {
      sec.querySelectorAll(".cm-menu[open]").forEach(function (m) { if (!m.contains(e.target)) m.open = false; });
      if (!e.target.closest(".cm-confirm, [data-status]")) closeConfirm();
    });

    // The filter row: All, or the Issues (most severe first).
    var filters = sec.querySelector(".cm-filters");
    var thread = sec.querySelector(".cm-thread");
    if (filters) {
      filters.hidden = false;
      filters.addEventListener("click", function (e) {
        var b = e.target.closest("button.cm-filter");
        if (!b) return;
        filters.querySelectorAll(".cm-filter").forEach(function (x) { x.setAttribute("aria-pressed", x === b ? "true" : "false"); });
        thread.setAttribute("data-show", b.getAttribute("data-filter"));
      });
    }

    // A link to a comment in a folded thread (closed Issues start folded) or one the filter
    // hides: unfold it, show All.
    function reveal(load) {
      var m = /^#(comment-\d+)$/.exec(location.hash);
      var c = m && document.getElementById(m[1]);
      // On a page of a long discussion, a comment on another page: go to its page.
      if (m && !c && !load && sec.querySelector(".pager")) return location.assign("/comments/" + m[1].slice(8));
      if (!c || !sec.contains(c)) return;
      for (var p = c; p && p !== sec; p = p.parentElement) {
        if (!p.classList.contains("is-collapsed")) continue;
        p.classList.remove("is-collapsed");
        p.querySelector(".cm-expand").hidden = true;
      }
      var all = filters && filters.querySelector('.cm-filter[data-filter=""]');
      if (all && !c.getClientRects().length) all.click();
      var b = c.querySelector(":scope > .cm-content > .cm-body");
      if (b) openBody(b, true);
      c.scrollIntoView({ block: "start" });
    }
    window.addEventListener("hashchange", function () { reveal(false); });
    reveal(true);

    // Votes. The arrows are forms, so they work without this; here they vote in place. Signed
    // out, they open the log-in pop-up.
    function showVote(form, score, mine) {
      form.querySelector(".cm-score").textContent = score;
      form.classList.toggle("is-up", mine > 0);
      form.classList.toggle("is-down", mine < 0);
      form.querySelector(".cm-up").setAttribute("aria-pressed", mine > 0 ? "true" : "false");
      form.querySelector(".cm-down").setAttribute("aria-pressed", mine < 0 ? "true" : "false");
    }
    sec.addEventListener("submit", function (e) {
      var form = e.target;
      if (!form.matches || !form.matches(".cm-vote") || !e.submitter) return;
      var c = form.closest(".cm");
      if (!signedIn) {
        e.preventDefault();
        var next = "/comments/" + c.id.slice(8);
        if (!(window.ocLogin && window.ocLogin("Log in or create an account to vote", next))) location.assign("/account?next=" + encodeURIComponent(next));
        return;
      }
      if (!window.fetch || !window.URLSearchParams) return;
      e.preventDefault();
      fetch(form.action, {
        method: "POST",
        credentials: "same-origin",
        headers: { accept: "application/json" },
        body: new URLSearchParams({ vote: e.submitter.value }),
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (d && typeof d.score === "number") showVote(form, d.score, d.vote);
        else if (d && d.error === "signin") location.assign("/account?next=" + encodeURIComponent("/comments/" + c.id.slice(8)));
      }, function () { /* leave it as it was */ });
    });

    if (!signedIn || !window.fetch) return;
    // The page is cached for everyone: fetch this person's votes, and the scores as they are now.
    // Then whom they can post as, if they are in an organization: the choice in the comment boxes.
    var postAs = fetch("/" + sec.getAttribute("data-target") + "/comments/votes", { credentials: "same-origin" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d) return [];
        sec.querySelectorAll(".cm-vote").forEach(function (form) {
          var id = form.closest(".cm").id.replace("comment-", "");
          showVote(form, d.scores[id] || 0, d.mine[id] || 0);
        });
        var as = d.as || [];
        if (as.length) [sec, tpl.content].forEach(function (root) {
          root.querySelectorAll(".cm-as").forEach(function (label) {
            var pick = label.querySelector("select");
            as.forEach(function (p) { pick.add(new Option(p.name, p.id)); });
            pick.disabled = label.hidden = false;
          });
        });
        if (d.asked || as.some(function (p) { return p.id.indexOf("bot-") === 0; })) document.dispatchEvent(new Event("oc-my-bots"));
        return as.map(function (p) { return p.id; });
      }).catch(function () { return []; /* the page's scores stay */ });
    fetch("/api/me", { credentials: "same-origin" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      return postAs.then(function (as) { menus(d && d.user, as); });
    }).catch(function () { /* no menus */ });
    function menus(me, as) {
      if (!me) return;
      var mod = me.role === "maintainer";
      // A manuscript's uploader gets its New version and Withdraw links, and no "Claim authorship": it's theirs.
      document.querySelectorAll("[data-not-uploader]").forEach(function (el) { el.hidden = el.getAttribute("data-not-uploader") === me.id; });
      document.querySelectorAll("[data-uploader]").forEach(function (el) { el.hidden = el.getAttribute("data-uploader") !== me.id; });
      var author = (sec.getAttribute("data-authors") || "").split(" ").indexOf(me.id) >= 0;
      sec.querySelectorAll(".cm[data-owner]").forEach(function (c) {
        var owner = c.getAttribute("data-owner");
        var own = owner === me.id || as.indexOf(owner) >= 0;
        // An Issue's toggle, in place of its state: for its poster, the paper's authors and maintainers;
        // not for the poster once an author closed it.
        c.querySelectorAll(":scope > .cm-content > .cm-issue-line > [data-ctl]").forEach(function (it) {
          var can = author || mod || (own && !it.hasAttribute("data-locked"));
          it.hidden = !can;
          it.previousElementSibling.hidden = can;
        });
        var menu = c.querySelector(":scope > .cm-content > .cm-actions > .cm-menu:not([data-st])");
        if (!menu) return;
        var any = false;
        menu.querySelectorAll("[data-can]").forEach(function (it) {
          var can = it.getAttribute("data-can");
          it.hidden = !(can === "own" ? own : can === "other" ? !own : mod);
          any = any || !it.hidden;
        });
        menu.hidden = !any;
      });
    }
  }

  setupNotifications();
  setupAutosave();
  setupComments();
  setupScans();
  renderTex();
  setupFolds();
  setupAccountLink();
  setupLoginDialog();
  scrollToHash();
  setupGridNav();
  setupYearPapers();
  setupHomeRankings();
  setupCopy();
  setupUpload();
  setupNavSearch();
  setupPaperKeys();
  foldSearchTips();
  setupNavMenu();
  setupManuscriptForm();
  setupPhotoPicker();
})();

// Old links to the homepage's contact panel (/#contact, /?paper=2024/123#contact): the form
// is its own page now.
(function () {
  function openContact() {
    if (location.hash === "#contact" && !document.getElementById("contact")) location.replace("/contact" + location.search);
  }
  window.addEventListener("hashchange", openContact);
  openContact();
})();

// "Report a problem" on a paper page links to /contact#paper=2024/123. The id travels in the
// fragment so that crawlers following the link all land on the one /contact address.
(function () {
  var input = document.getElementById("c-paper");
  var m = /^#paper=(\d{4}\/\d{1,6})$/.exec(decodeURIComponent(location.hash));
  if (!input || !m || input.value) return;
  input.value = m[1];
  var topic = document.getElementById("c-topic");
  if (topic && topic.querySelector('option[value="paper"]')) topic.value = "paper";
})();

// A profile's "Papers listing <name>" line: its owner gets "Add or remove papers" instead (the page
// is cached for everyone, so who's looking is asked here).
(function () {
  var more = document.querySelector(".profile-more[data-owner]");
  if (!more || !/(^|; )oc_login=/.test(document.cookie)) return;
  fetch("/api/me", { credentials: "same-origin" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    var me = d && d.user;
    if (!me || me.id !== more.getAttribute("data-owner")) return;
    var a = more.querySelector("a");
    a.href = "/account/papers";
    a.removeAttribute("rel");
    a.textContent = "Add or remove papers";
    more.hidden = false;
  }, function () { /* the search link stays */ });
})();

// The ⋯ menus on the "Your papers" page close when you click elsewhere.
(function () {
  if (!document.querySelector(".find-menu")) return;
  document.addEventListener("click", function (e) {
    document.querySelectorAll(".find-menu[open]").forEach(function (m) { if (!m.contains(e.target)) m.open = false; });
  });
})();
