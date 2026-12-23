'use strict';
// Headless Chromium on the CI runner now and then refuses a full-page capture with
// "Protocol error (Page.captureScreenshot): Unable to capture screenshot". The same commit passes
// on a re-run, so it is the browser, not the page. Retry that one error a couple of times; any other
// error, and the last failed try, still fails the test.
const TRANSIENT = /Unable to capture screenshot/;

/** page.screenshot(options), retried only on Chromium's transient capture error. */
async function captureScreenshot(page, options = {}, { attempts = 3, waitMs = 250 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await page.screenshot(options);
    } catch (err) {
      if (attempt >= attempts || !TRANSIENT.test(String(err && err.message))) throw err;
      await new Promise(resolve => setTimeout(resolve, waitMs * attempt));
    }
  }
}

module.exports = { captureScreenshot, TRANSIENT };
