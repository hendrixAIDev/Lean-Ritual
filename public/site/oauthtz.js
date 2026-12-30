"use strict";
(function () {
  try {
    var tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz !== "string" || !tz || tz.length > 64) return;
    if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(tz)) return;
    var inputs = document.querySelectorAll('input[name="timezone"]');
    for (var i = 0; i < inputs.length; i++) {
      inputs[i].value = tz;
    }
  } catch (e) {}
})();
