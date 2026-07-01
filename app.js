/* ===========================================================
   RELAY — app.js
   Peer-to-peer file transfer using WebRTC data channels.
   PeerJS's free public cloud is used only to exchange the initial
   connection handshake (signaling) — the actual file data flows
   directly between the two browsers, not through any server.
   =========================================================== */

(() => {
  "use strict";

  /* ---------- config ---------- */
  const CHUNK_SIZE = 64 * 1024; // 64KB per chunk — safe across browsers
  const BUFFERED_AMOUNT_HIGH = 8 * 1024 * 1024; // pause sending above 8MB queued
  const BUFFERED_AMOUNT_LOW = 2 * 1024 * 1024; // resume once below 2MB queued
  const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L, easy to read aloud

  const ICE_CONFIG = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:global.stun.twilio.com:3478" },
      // To support devices on strict/corporate networks, add a TURN server here, e.g.:
      // { urls: "turn:your-turn-host:3478", username: "...", credential: "..." },
    ],
  };

  /* ---------- tiny helpers ---------- */
  const $ = (id) => document.getElementById(id);

  function randomCode(len = 10) {
    let out = "";
    const arr = new Uint32Array(len);
    crypto.getRandomValues(arr);
    for (let i = 0; i < len; i++) out += CODE_CHARS[arr[i] % CODE_CHARS.length];
    return out;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let val = bytes / 1024, i = 0;
    while (val >= 1024 && i < units.length - 1) { val /= 1024; i++; }
    return `${val.toFixed(val >= 10 ? 0 : 1)} ${units[i]}`;
  }

  function formatMbps(bytesPerSec) {
    const mbps = (bytesPerSec * 8) / 1_000_000;
    return `${mbps < 10 ? mbps.toFixed(1) : Math.round(mbps)} Mbps`;
  }

  function formatEta(seconds) {
    if (!isFinite(seconds) || seconds < 0) return "—";
    if (seconds < 1) return "< 1s";
    const m = Math.floor(seconds / 60);
    const s = Math.round(seconds % 60);
    if (m === 0) return `${s}s`;
    if (m < 60) return `${m}m ${s}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }

  /** Tracks throughput over a short rolling window for stable speed/ETA readouts. */
  class SpeedTracker {
    constructor(windowMs = 2500) {
      this.windowMs = windowMs;
      this.samples = []; // {t, bytes}
    }
    add(totalBytesSoFar) {
      const now = performance.now();
      this.samples.push({ t: now, bytes: totalBytesSoFar });
      while (this.samples.length > 2 && now - this.samples[0].t > this.windowMs) {
        this.samples.shift();
      }
    }
    bytesPerSec() {
      if (this.samples.length < 2) return 0;
      const first = this.samples[0];
      const last = this.samples[this.samples.length - 1];
      const dt = (last.t - first.t) / 1000;
      if (dt <= 0) return 0;
      return (last.bytes - first.bytes) / dt;
    }
  }

  /* ---------- view routing ---------- */
  const views = {
    home: $("view-home"),
    receive: $("view-receive"),
    send: $("view-send"),
  };

  function showView(name) {
    Object.values(views).forEach((v) => v.classList.remove("view--active"));
    views[name].classList.add("view--active");
    if (name === "receive") initReceiveView();
    if (name === "send") resetSendView();
  }

  document.querySelectorAll("[data-nav]").forEach((el) => {
    el.addEventListener("click", () => {
      teardown();
      showView(el.dataset.nav);
    });
  });

  /* ---------- shared teardown when leaving a flow ---------- */
  let activePeer = null;
  let activeConn = null;

  function teardown() {
    if (activeConn) { try { activeConn.close(); } catch (e) {} activeConn = null; }
    if (activePeer) { try { activePeer.destroy(); } catch (e) {} activePeer = null; }
  }
  window.addEventListener("beforeunload", teardown);

  /* ===========================================================
     RECEIVE FLOW
     =========================================================== */

  let rxInitialized = false;
  let rxCurrentMeta = null;
  let rxBuffers = [];
  let rxReceivedBytes = 0;
  let rxSpeed = new SpeedTracker();
  let rxItemEl = null;

  function initReceiveView() {
    // Fresh peer + code every time the view is entered
    teardown();
    rxInitialized = false;
    $("incoming-list").innerHTML = "";
    setRxStatus(false);
    $("receive-code").textContent = "generating…";
    startReceivePeer();
  }

  function startReceivePeer(attempt = 0) {
    const code = randomCode();
    const peer = new Peer(code, { config: ICE_CONFIG, debug: 0 });
    activePeer = peer;

    peer.on("open", () => {
      $("receive-code").textContent = code;
      renderQr(code);
    });

    peer.on("connection", (conn) => {
      // Only accept one active connection at a time
      if (activeConn) { conn.close(); return; }
      activeConn = conn;
      wireReceiverConnection(conn);
    });

    peer.on("error", (err) => {
      if (err && err.type === "unavailable-id" && attempt < 5) {
        // extremely unlikely collision — just try a new code
        startReceivePeer(attempt + 1);
        return;
      }
      console.error("Peer error (receive):", err);
    });
  }

  function renderQr(code) {
    const wrap = $("qr-wrap");
    if (typeof QRCode === "undefined") { wrap.hidden = true; return; }
    try {
      const url = `${location.origin}${location.pathname}#send=${code}`;
      QRCode.toCanvas($("qr-canvas"), url, { width: 120, margin: 1, color: { dark: "#0a0e14", light: "#ffffff" } }, (err) => {
        wrap.hidden = !!err;
      });
    } catch (e) {
      wrap.hidden = true;
    }
  }

  function setRxStatus(connected) {
    $("rx-status-dot").className = connected ? "status-dot status-dot--ok" : "status-dot";
    $("rx-status-text").textContent = connected ? "Connected — receiving ready" : "No devices connected";
    $("rx-pulse").className = "link-track__pulse" + (connected ? " link-track__pulse--connected" : "");
    $("rx-node-peer").classList.toggle("node--ghost", !connected);
  }

  function wireReceiverConnection(conn) {
    conn.on("open", () => setRxStatus(true));

    conn.on("data", (data) => {
      if (!data || typeof data !== "object") return;

      if (data.type === "meta") {
        rxCurrentMeta = data;
        rxBuffers = [];
        rxReceivedBytes = 0;
        rxSpeed = new SpeedTracker();
        rxItemEl = createIncomingItem(data);
      } else if (data.type === "chunk") {
        if (!rxCurrentMeta) return;
        rxBuffers.push(data.data);
        rxReceivedBytes += data.data.byteLength;
        rxSpeed.add(rxReceivedBytes);
        updateIncomingItem(rxItemEl, rxReceivedBytes, rxCurrentMeta.size);
        if (rxReceivedBytes >= rxCurrentMeta.size) {
          finalizeIncomingFile();
        }
      } else if (data.type === "cancelled") {
        if (rxItemEl) rxItemEl.remove();
        rxCurrentMeta = null;
      }
    });

    conn.on("close", () => {
      setRxStatus(false);
      activeConn = null;
    });
    conn.on("error", (e) => console.error("Connection error (receive):", e));
  }

  function createIncomingItem(meta) {
    const el = document.createElement("div");
    el.className = "incoming-item";
    el.innerHTML = `
      <div class="incoming-item__row">
        <span class="incoming-item__name">${escapeHtml(meta.name)}</span>
        <span class="incoming-item__meta">${formatBytes(meta.size)}</span>
      </div>
      <div class="incoming-item__bar"><div class="incoming-item__fill"></div></div>
    `;
    $("incoming-list").prepend(el);
    return el;
  }

  function updateIncomingItem(el, received, total) {
    if (!el) return;
    const pct = total > 0 ? Math.min(100, (received / total) * 100) : 100;
    el.querySelector(".incoming-item__fill").style.width = `${pct}%`;
    el.querySelector(".incoming-item__meta").textContent = `${formatBytes(received)} / ${formatBytes(total)}`;
  }

  function finalizeIncomingFile() {
    const meta = rxCurrentMeta;
    const blob = new Blob(rxBuffers, { type: meta.mime || "application/octet-stream" });
    const url = URL.createObjectURL(blob);

    const row = document.createElement("div");
    row.className = "incoming-item__row";
    const link = document.createElement("a");
    link.className = "incoming-item__download";
    link.href = url;
    link.download = meta.name;
    link.innerHTML = `
      <svg viewBox="0 0 20 20" width="15" height="15" fill="none"><path d="M10 3v9M10 12l-4-4M10 12l4-4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 15v1a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
      Download ${escapeHtml(meta.name)}
    `;
    if (rxItemEl) rxItemEl.appendChild(link);

    rxCurrentMeta = null;
    rxBuffers = [];
    rxReceivedBytes = 0;
  }

  function escapeHtml(str) {
    const d = document.createElement("div");
    d.textContent = str;
    return d.innerHTML;
  }

  $("copy-code-btn").addEventListener("click", async () => {
    const code = $("receive-code").textContent;
    try {
      await navigator.clipboard.writeText(code);
      const btn = $("copy-code-btn");
      btn.classList.add("copied");
      setTimeout(() => btn.classList.remove("copied"), 1200);
    } catch (e) { /* clipboard unavailable — ignore */ }
  });

  /* ===========================================================
     SEND FLOW
     =========================================================== */

  let selectedFiles = [];
  let sendCancelled = false;

  function resetSendView() {
    teardown();
    selectedFiles = [];
    sendCancelled = false;
    $("send-step-connect").hidden = false;
    $("send-step-picker").hidden = true;
    $("send-step-progress").hidden = true;
    $("send-step-done").hidden = true;
    $("code-input").value = "";
    $("connect-error").hidden = true;
    $("file-list").innerHTML = "";
    $("send-bar").hidden = true;
    $("connect-btn").disabled = false;
    $("connect-btn").textContent = "Connect";

    // Support ?#send=CODE from a scanned QR code
    const hash = location.hash.match(/send=([A-Za-z0-9]+)/);
    if (hash) $("code-input").value = hash[1].toUpperCase();
  }

  $("connect-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const code = $("code-input").value.trim().toUpperCase();
    if (code.length < 4) return;
    connectToReceiver(code);
  });

  function connectToReceiver(code) {
    $("connect-error").hidden = true;
    $("connect-btn").disabled = true;
    $("connect-btn").textContent = "Connecting…";

    teardown();
    const peer = new Peer(undefined, { config: ICE_CONFIG, debug: 0 });
    activePeer = peer;

    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        showConnectError("Couldn't reach that device. Check the code and try again.");
      }
    }, 15000);

    peer.on("open", () => {
      const conn = peer.connect(code, { reliable: true });
      activeConn = conn;

      conn.on("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        $("send-step-connect").hidden = true;
        $("send-step-picker").hidden = false;
        wireSenderConnection(conn);
      });

      conn.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        showConnectError("No device found with that code.");
      });
    });

    peer.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (err && err.type === "peer-unavailable") {
        showConnectError("No device found with that code.");
      } else {
        showConnectError("Connection failed. Check your internet and try again.");
      }
    });
  }

  function showConnectError(msg) {
    $("connect-error").textContent = msg;
    $("connect-error").hidden = false;
    $("connect-btn").disabled = false;
    $("connect-btn").textContent = "Connect";
  }

  function wireSenderConnection(conn) {
    conn.on("close", () => {
      activeConn = null;
    });
  }

  /* ---- file picking ---- */
  const dropzone = $("dropzone");
  const fileInput = $("file-input");

  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); }
  });
  ["dragenter", "dragover"].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => { e.preventDefault(); dropzone.classList.add("drag-over"); })
  );
  ["dragleave", "drop"].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => { e.preventDefault(); dropzone.classList.remove("drag-over"); })
  );
  dropzone.addEventListener("drop", (e) => {
    addFiles(Array.from(e.dataTransfer.files || []));
  });
  fileInput.addEventListener("change", (e) => {
    addFiles(Array.from(e.target.files || []));
    fileInput.value = "";
  });

  function addFiles(files) {
    if (!files.length) return;
    selectedFiles.push(...files);
    renderFileList();
  }

  function removeFile(index) {
    selectedFiles.splice(index, 1);
    renderFileList();
  }

  function renderFileList() {
    const list = $("file-list");
    list.innerHTML = "";
    selectedFiles.forEach((file, i) => {
      const row = document.createElement("div");
      row.className = "file-row";
      row.innerHTML = `
        <span class="file-row__name">${escapeHtml(file.name)}</span>
        <span class="file-row__size">${formatBytes(file.size)}</span>
        <button class="file-row__remove" aria-label="Remove">✕</button>
      `;
      row.querySelector(".file-row__remove").addEventListener("click", () => removeFile(i));
      list.appendChild(row);
    });

    const bar = $("send-bar");
    if (selectedFiles.length) {
      const total = selectedFiles.reduce((s, f) => s + f.size, 0);
      $("send-total-label").textContent = `${selectedFiles.length} file${selectedFiles.length > 1 ? "s" : ""} · ${formatBytes(total)}`;
      bar.hidden = false;
    } else {
      bar.hidden = true;
    }
  }

  $("send-files-btn").addEventListener("click", () => {
    if (!selectedFiles.length || !activeConn) return;
    startSending(selectedFiles, activeConn);
  });

  /* ---- sending with backpressure + progress ---- */

  function waitForBufferedAmountLow(conn) {
    return new Promise((resolve) => {
      const dc = conn.dataChannel;
      if (!dc || dc.bufferedAmount < BUFFERED_AMOUNT_HIGH) return resolve();
      dc.bufferedAmountLowThreshold = BUFFERED_AMOUNT_LOW;
      const handler = () => {
        dc.removeEventListener("bufferedamountlow", handler);
        resolve();
      };
      dc.addEventListener("bufferedamountlow", handler);
    });
  }

  async function startSending(files, conn) {
    sendCancelled = false;
    $("send-step-picker").hidden = true;
    $("send-step-progress").hidden = false;

    const totalBytes = files.reduce((s, f) => s + f.size, 0);
    let sentBytes = 0;
    const speed = new SpeedTracker();
    const ringFill = $("progress-ring-fill");
    const CIRC = 439.8;

    function paint() {
      const pct = totalBytes > 0 ? sentBytes / totalBytes : 1;
      $("progress-percent").textContent = `${Math.round(pct * 100)}%`;
      ringFill.style.strokeDashoffset = `${CIRC * (1 - pct)}`;
      const bps = speed.bytesPerSec();
      $("stat-speed").textContent = bps > 0 ? formatMbps(bps) : "—";
      $("stat-remaining").textContent = formatBytes(Math.max(0, totalBytes - sentBytes));
      $("stat-eta").textContent = bps > 0 ? formatEta((totalBytes - sentBytes) / bps) : "—";
    }
    paint();

    for (let i = 0; i < files.length; i++) {
      if (sendCancelled) return;
      const file = files[i];
      $("transfer-file-name").textContent = file.name;

      conn.send({ type: "meta", name: file.name, size: file.size, mime: file.type, index: i, total: files.length });

      let offset = 0;
      while (offset < file.size) {
        if (sendCancelled) return;
        const slice = file.slice(offset, offset + CHUNK_SIZE);
        const buffer = await slice.arrayBuffer();

        await waitForBufferedAmountLow(conn);
        if (sendCancelled) return;

        conn.send({ type: "chunk", data: buffer });
        offset += buffer.byteLength;
        sentBytes += buffer.byteLength;
        speed.add(sentBytes);
        paint();
      }
    }

    paint();
    showSendDone(files.length);
  }

  function showSendDone(count) {
    $("send-step-progress").hidden = true;
    $("send-step-done").hidden = false;
    $("done-sub").textContent = `${count} file${count > 1 ? "s" : ""} delivered.`;
  }

  $("cancel-send-btn").addEventListener("click", () => {
    sendCancelled = true;
    if (activeConn) { try { activeConn.send({ type: "cancelled" }); } catch (e) {} }
    $("send-step-progress").hidden = true;
    $("send-step-picker").hidden = false;
  });

  $("send-more-btn").addEventListener("click", () => {
    selectedFiles = [];
    renderFileList();
    $("send-step-done").hidden = true;
    $("send-step-picker").hidden = false;
  });
})();
