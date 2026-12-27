(function () {
  const CACHE = "astro-tabs";
  const PROXY_PREFIX = location.origin + "/~/scramjet/";
  const UNDO_MS = 6000;
  const MAX_ICON_BYTES = 100 * 1024;

  let dock = null;
  let panel = null;
  let button = null;
  let count = null;
  let open = false;
  let activeId = null;
  let pendingId = null;
  let closed = null;
  let closedTimer = null;
  let renderTurn = 0;
  let writes = Promise.resolve();

  const frames = () =>
    Array.from(document.querySelectorAll("iframe[data-uuid]"));
  const frameFor = (id) =>
    document.querySelector('iframe[data-uuid="' + id + '"]');

  async function getData() {
    const cache = await caches.open(CACHE);
    const keys = await cache.keys();
    const data = [];

    for (const key of keys) {
      try {
        data.push(await cache.match(key).then((res) => res.json()));
      } catch (e) {
        /* skip corrupt record */
      }
    }

    // Rewriting a cache entry moves it to the end, so order by creation time.
    return data.sort(function (a, b) {
      return (a.created || 0) - (b.created || 0);
    });
  }

  async function saveRecord(record) {
    const cache = await caches.open(CACHE);
    await cache.put(
      "/" + record.id + ".json",
      new Response(JSON.stringify(record), {
        headers: { "Content-Type": "application/json" }
      })
    );
  }

  function whenConnected() {
    if (window.proxyStatus === "connected") return Promise.resolve(true);
    if (window.proxyStatus === "error") return Promise.resolve(false);

    return new Promise(function (resolve) {
      window.addEventListener("proxy:status", function onStatus(e) {
        const state = e.detail.state;
        if (state !== "connected" && state !== "error") return;
        window.removeEventListener("proxy:status", onStatus);
        resolve(state === "connected");
      });
    });
  }

  // Sites can set a fragment that isn't valid percent-encoding, which would
  // make decoding the whole address throw.
  function decodeLocation(current) {
    const at = current.indexOf("#");
    if (at === -1) return window.scramjet.decodeUrl(current);

    let hash = current.slice(at + 1);
    try {
      hash = decodeURIComponent(hash);
    } catch (e) {
      /* keep it as the site wrote it */
    }
    return window.scramjet.decodeUrl(current.slice(0, at)) + "#" + hash;
  }

  // Some sites rewrite their own address and end up with it proxied twice.
  function realAddress(current) {
    let href = current;
    while (href.startsWith(PROXY_PREFIX)) href = decodeLocation(href);
    return href;
  }

  // Remember where a tab has been browsed to, so it reopens there.
  async function syncRecord(frame) {
    let href;
    let title;

    try {
      const current = frame.contentWindow.location.href;
      if (!current.startsWith(PROXY_PREFIX)) return;
      href = realAddress(current);
      if (!/^https?:\/\//.test(href)) return;
      title = frame.contentDocument.title.trim() || hostOf(href);
    } catch (e) {
      return;
    }

    if (frame.dataset.href === href && frame.dataset.title === title) return;
    frame.dataset.href = href;
    frame.dataset.title = title;

    await updateRecord(frame.dataset.uuid, { href: href, title: title });
  }

  // Changes to saved tabs run one at a time, so a late save can't undo a close.
  function queueWrite(task) {
    writes = writes.then(task).catch(function (e) {
      console.warn("[tabs] couldn't save:", e);
    });
    return writes;
  }

  function updateRecord(id, changes) {
    return queueWrite(async function () {
      const cache = await caches.open(CACHE);
      const saved = await cache.match("/" + id + ".json");
      if (!saved) return;

      const record = Object.assign(await saved.json(), changes);
      await saveRecord(record);
      updateCard(record);
    });
  }

  function readAsDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  // The proxy can stall on a request, so give up and try again.
  async function fetchIcon(src) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(src, { signal: AbortSignal.timeout(6000) });
        const blob = await res.blob();
        const usable =
          res.ok &&
          blob.type.startsWith("image/") &&
          blob.size <= MAX_ICON_BYTES;
        return usable ? await readAsDataUrl(blob) : "";
      } catch (e) {
        /* stalled or dropped */
      }
    }
    return "";
  }

  // Icons are stored with the tab so the shelf can show them before the proxy
  // is connected.
  async function syncIcon(frame) {
    let src;
    let host;

    try {
      const page = frame.contentWindow.location.href;
      if (!page.startsWith(PROXY_PREFIX)) return;
      const address = realAddress(page);
      host = hostOf(address);

      const link = frame.contentDocument.querySelector('link[rel~="icon" i]');
      src = (link && link.href) || new URL("/favicon.ico", address).href;
      if (!src.startsWith(PROXY_PREFIX)) src = window.scramjet.encodeUrl(src);
    } catch (e) {
      return;
    }

    const icon = await fetchIcon(src);
    if (icon && frame.isConnected)
      await updateRecord(frame.dataset.uuid, { icon: icon, iconHost: host });
  }

  function headerOffset() {
    const header = document.querySelector(".header");
    return header ? Math.round(header.getBoundingClientRect().height) : 0;
  }

  function placeFrame(frame) {
    const offset = headerOffset();
    frame.style.position = "fixed";
    frame.style.top = offset + "px";
    frame.style.left = "0";
    frame.style.width = "100%";
    // iframes are replaced elements: top+bottom+height:auto collapses to the
    // intrinsic 150px, so the height must be explicit.
    frame.style.height = "calc(100dvh - " + offset + "px)";
    frame.style.zIndex = "500";
  }

  function makeFrame(record) {
    const frame = document.createElement("iframe");
    frame.classList.add("proxy-iframe", "tab-frame");
    frame.dataset.uuid = record.id;
    frame.src = window.scramjet.encodeUrl(record.href);
    frame.addEventListener("load", function () {
      syncRecord(frame);
      syncIcon(frame);
    });
    placeFrame(frame);
    frame.style.display = "none";
    document.body.appendChild(frame);
    return frame;
  }

  function setScrollLock(on) {
    document.documentElement.style.overflow = on ? "hidden" : "";
  }

  function showFrame(id) {
    pendingId = null;
    window.scrollTo({ top: 0, behavior: "instant" });
    setScrollLock(true);
    frames().forEach(function (frame) {
      frame.style.display = frame.dataset.uuid === id ? "block" : "none";
      if (frame.dataset.uuid === id) placeFrame(frame);
    });
    activeId = id;
    if (dock && open) setOpen(false);
    else render();
  }

  function hideFrames() {
    pendingId = null;
    setScrollLock(false);
    frames().forEach(function (frame) {
      frame.style.display = "none";
    });
    activeId = null;
    render();
  }

  async function openTab(url) {
    // Throws on a malformed address, before anything is saved.
    url = new URL(url).href;

    const record = {
      id:
        window.crypto && crypto.randomUUID
          ? crypto.randomUUID()
          : String(Date.now()) + Math.random().toString(16).slice(2),
      title: hostOf(url),
      href: url,
      created: Date.now()
    };

    await saveRecord(record);

    const frame = makeFrame(record);
    showFrame(record.id);

    return { id: record.id, iframe: frame };
  }

  async function activate(id) {
    if (id === activeId) {
      hideFrames();
      return;
    }

    if (!frameFor(id)) {
      pendingId = id;
      const connected = await whenConnected();
      if (pendingId !== id) return;

      if (!connected) {
        pendingId = null;
        if (window.notify)
          window.notify.show("The proxy isn't connected.", "warning");
        return;
      }

      const record = (await getData()).find(function (r) {
        return r.id === id;
      });
      if (!record || pendingId !== id) return;
      makeFrame(record);
    }

    showFrame(id);
  }

  async function remove(id) {
    if (pendingId === id) pendingId = null;

    const frame = frameFor(id);
    if (frame) frame.remove();
    if (activeId === id) {
      activeId = null;
      setScrollLock(false);
    }

    await queueWrite(async function () {
      const cache = await caches.open(CACHE);
      const saved = await cache.match("/" + id + ".json");
      if (!saved) return;
      const record = await saved.json();
      await cache.delete("/" + id + ".json");
      closed = record;
    });

    clearTimeout(closedTimer);
    closedTimer = setTimeout(function () {
      closed = null;
      render();
    }, UNDO_MS);

    await render();

    const undo = panel && panel.querySelector(".tab-undo");
    if (undo) undo.focus({ preventScroll: true });
  }

  async function restore() {
    if (!closed) return;
    const record = closed;
    closed = null;
    clearTimeout(closedTimer);

    await queueWrite(() => saveRecord(record));
    await render();

    const card = cardFor(record.id);
    if (card) card.querySelector(".tab-main").focus({ preventScroll: true });
  }

  function newTab() {
    const focusSearch = function () {
      const input = document.querySelector(".home-input");
      if (!input) return;
      input.value = "";
      input.focus();
    };

    setOpen(false);
    hideFrames();

    if (location.pathname === "/") {
      focusSearch();
      return;
    }

    window.addEventListener("router:end", focusSearch, { once: true });
    window.router.go("/");
  }

  function hostOf(href) {
    try {
      return new URL(href).hostname;
    } catch (e) {
      return href;
    }
  }

  const cardFor = (id) =>
    panel && panel.querySelector('[data-tab-id="' + id + '"]');

  function fillIcon(slot, record) {
    const letter = function () {
      slot.textContent = hostOf(record.href).replace(/^www\./, "").charAt(0);
    };

    if (!record.icon || record.iconHost !== hostOf(record.href)) {
      letter();
      return;
    }

    const img = document.createElement("img");
    img.alt = "";
    img.onerror = letter;
    img.src = record.icon;
    slot.replaceChildren(img);
  }

  // Edit the card in place, since rebuilding it would drop clicks and focus.
  function updateCard(record) {
    const card = cardFor(record.id);
    if (!card) return;

    card.querySelector(".tab-title").textContent = record.title;
    card.querySelector(".tab-link").textContent = hostOf(record.href);
    card
      .querySelector(".tab-close")
      .setAttribute("aria-label", "Close " + record.title);
    fillIcon(card.querySelector(".tab-icon"), record);
  }

  function makeCard(record) {
    const card = document.createElement("div");
    card.className = "tab-card" + (record.id === activeId ? " active" : "");
    card.setAttribute("role", "listitem");
    card.dataset.tabId = record.id;

    const main = document.createElement("button");
    main.type = "button";
    main.className = "tab-main";

    const icon = document.createElement("span");
    icon.className = "tab-icon";
    icon.setAttribute("aria-hidden", "true");
    fillIcon(icon, record);

    const text = document.createElement("span");
    text.className = "tab-text";

    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = record.title;

    const link = document.createElement("span");
    link.className = "tab-link";
    link.textContent = hostOf(record.href);

    text.append(title, link);
    main.append(icon, text);
    main.addEventListener("click", function () {
      activate(record.id);
    });

    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-close";
    close.setAttribute("aria-label", "Close " + record.title);
    close.textContent = "×";
    close.addEventListener("click", function () {
      remove(record.id);
    });

    card.append(main, close);
    return card;
  }

  function makeUndo(record) {
    const row = document.createElement("div");
    row.className = "tab-closed";
    row.setAttribute("role", "listitem");

    const label = document.createElement("span");
    label.className = "tab-title";
    label.textContent = "Closed " + record.title;

    const undo = document.createElement("button");
    undo.type = "button";
    undo.className = "tab-undo";
    undo.textContent = "Undo";
    undo.setAttribute("aria-label", "Reopen " + record.title);
    undo.addEventListener("click", restore);

    row.append(label, undo);
    return row;
  }

  async function render() {
    if (!panel) return;

    const turn = ++renderTurn;
    const data = await getData();
    if (turn !== renderTurn) return;

    if (count) {
      count.hidden = !data.length;
      count.textContent = String(data.length);
    }

    const rows = data.map(makeCard);

    // The undo row takes the closed tab's place in the list.
    if (closed) {
      const after = data.findIndex(function (record) {
        return (record.created || 0) > (closed.created || 0);
      });
      rows.splice(after === -1 ? rows.length : after, 0, makeUndo(closed));
    }

    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "tabs-empty";
      empty.textContent = "No tabs yet — search to open one.";
      rows.push(empty);
    }

    panel.replaceChildren(...rows);
  }

  function setOpen(value) {
    open = value;
    dock.classList.toggle("open", open);
    button.setAttribute("aria-expanded", String(open));
    button.setAttribute("aria-label", open ? "Close tabs" : "Open tabs");
    if (open) render();
  }

  function init() {
    dock = document.getElementById("tabs-dock");
    panel = document.getElementById("tabs-list");
    button = document.getElementById("tabs-btn");
    count = document.getElementById("tabs-count");

    if (!dock || !panel || !button) return;

    button.addEventListener("click", function () {
      setOpen(!open);
    });

    document.getElementById("tabs-new").addEventListener("click", newTab);

    document.addEventListener("pointerdown", function (e) {
      if (open && !dock.contains(e.target)) setOpen(false);
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && open) setOpen(false);
    });

    // Tab frames sit above the page, so put them away when navigating.
    window.addEventListener("router:begin", hideFrames);
    document.addEventListener("click", function (e) {
      const link = e.target.closest && e.target.closest(".header a[href]");
      if (link && link.href === location.href) hideFrames();
    });

    // Single-page sites change URL and title without firing load.
    setInterval(function () {
      const frame = activeId && frameFor(activeId);
      if (frame) syncRecord(frame);
    }, 1000);

    render();
  }

  window.tabs = {
    open: openTab,
    activate: activate,
    remove: remove,
    deactivate: hideFrames,
    refresh: render
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
