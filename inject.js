// Runs inside each Messenger / Business Suite page (main world), injected by
// main.js on dom-ready. Reports three independent "new message" signals back
// through window.__nerdsIPC (exposed by preload.js), so the app still notices a
// message if Meta changes any one of them:
//   1. unread count in the page title, e.g. "(3) Messenger"
//   2. web notifications the page tries to show (window + service worker)
//   3. the page's own incoming-message chime
(function () {
  if (window.__nerdsMessengerInjected) return;
  window.__nerdsMessengerInjected = true;

  const ipc = window.__nerdsIPC;
  if (!ipc) {
    console.warn('[NERDS Messenger] __nerdsIPC missing - guest preload did not load');
    return;
  }

  // ── 1. Title watcher (unread count) ──
  let lastCount = -1;
  function pushCount() {
    const match = document.title.match(/\((\d+)\+?\)/);
    const count = match ? parseInt(match[1], 10) : 0;
    if (count !== lastCount) {
      lastCount = count;
      ipc.sendUnreadCount(count);
    }
  }
  const titleObserver = new MutationObserver(pushCount);
  titleObserver.observe(document.head || document.documentElement, {
    childList: true, characterData: true, subtree: true,
  });
  setInterval(pushCount, 2000);
  pushCount();

  // ── 2. Notification interceptor ──
  // Routed to a native toast by main.js. The page's own HTML5 notification is
  // NOT created, otherwise Windows would show two toasts for one message.
  function report(title, options) {
    ipc.sendNotification({
      title: typeof title === 'string' ? title : 'New Message',
      body: options && typeof options.body === 'string' ? options.body : '',
    });
  }

  class NerdsNotification extends EventTarget {
    constructor(title, options = {}) {
      super();
      this.title = title;
      this.body = options.body || '';
      this.onclick = null;
      this.onclose = null;
      this.onerror = null;
      this.onshow = null;
      report(title, options);
    }
    close() {}
    static get permission() { return 'granted'; }
    static requestPermission(cb) {
      if (cb) cb('granted');
      return Promise.resolve('granted');
    }
  }
  window.Notification = NerdsNotification;

  if (window.ServiceWorkerRegistration) {
    ServiceWorkerRegistration.prototype.showNotification = function (title, options) {
      report(title, options);
      return Promise.resolve();
    };
  }

  // ── 3. Chime detector ──
  // Meta plays its incoming-message sound in-page. main.js only counts it
  // while the window is unfocused, so sounds from your own sending are ignored.
  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    // Skip <video> so autoplaying chat videos don't count as messages
    if (!(this instanceof HTMLVideoElement)) ipc.sendChime();
    return origPlay.apply(this, arguments);
  };

  if (window.AudioBufferSourceNode) {
    const origStart = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function () {
      ipc.sendChime();
      return origStart.apply(this, arguments);
    };
  }

  console.log('[NERDS Messenger] watcher initialized');
})();
