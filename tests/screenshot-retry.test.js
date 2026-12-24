'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { captureScreenshot } = require('./helpers/screenshot');

const CAPTURE_ERROR = 'page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot';
const fakePage = outcomes => {
  const calls = [];
  return {
    calls,
    async screenshot(options) {
      calls.push(options);
      const next = outcomes.shift();
      if (next instanceof Error) throw next;
      return next;
    }
  };
};

test('a transient capture error is retried and the next picture is returned', async () => {
  const page = fakePage([new Error(CAPTURE_ERROR), Buffer.from('png')]);
  const shot = await captureScreenshot(page, { fullPage: true }, { waitMs: 1 });
  assert.equal(shot.toString(), 'png');
  assert.deepEqual(page.calls, [{ fullPage: true }, { fullPage: true }]);
});

test('the capture error still fails once every try is used up', async () => {
  const page = fakePage([new Error(CAPTURE_ERROR), new Error(CAPTURE_ERROR), new Error(CAPTURE_ERROR)]);
  await assert.rejects(captureScreenshot(page, {}, { waitMs: 1 }), /Unable to capture screenshot/);
  assert.equal(page.calls.length, 3);
});

test('any other error is not retried', async () => {
  const page = fakePage([new Error('Target page, context or browser has been closed'), Buffer.from('png')]);
  await assert.rejects(captureScreenshot(page, {}, { waitMs: 1 }), /has been closed/);
  assert.equal(page.calls.length, 1);
});
