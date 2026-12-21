// Tells us when one of our own scripts fails in a visitor's browser (worker/src/browserreports.ts).
// Its own file, loaded first, so it also hears about an app.js the browser can't run at all.
(function () {
  "use strict";
  if (!navigator.sendBeacon) return;
  var left = 3; // reports per page
  function send(message, file, line) {
    if (left < 1 || !message || String(file).indexOf(location.origin + "/static/") !== 0) return;
    left--;
    navigator.sendBeacon("/api/browser-report", JSON.stringify({ message: String(message), file: file, line: line, page: location.pathname }));
  }
  window.addEventListener("error", function (e) { send(e.message, e.filename, e.lineno); });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    // Where it happened: the first address in the stack.
    var at = r && /(https?:\/\/[^\s()]+?):(\d+)(?::\d+)?(?:\)|\s|$)/.exec(String(r.stack));
    if (at) send(r.name + ": " + r.message, at[1], Number(at[2]));
  });
})();
