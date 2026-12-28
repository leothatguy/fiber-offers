import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const APP_JS = new URL("../../demo/public/app.js", import.meta.url);

function loadSetBusyHarness() {
  const makeButton = (id, { disabled = false, inLoginDialog = false } = {}) => ({
    id,
    disabled,
    dataset: {},
    closest(selector) {
      return selector === "#operatorLoginDialog" && inLoginDialog ? {} : null;
    }
  });
  const loginSubmit = makeButton("loginSubmit", { inLoginDialog: true });
  const loginCancel = makeButton("loginCancel", { inLoginDialog: true });
  const requestInvoiceButton = makeButton("requestInvoiceButton", { disabled: false });
  const otherButton = makeButton("otherButton", { disabled: true });
  const buttons = [loginSubmit, loginCancel, requestInvoiceButton, otherButton];

  const recurrenceCalls = [];
  const state = { busyCount: 0, offerResponse: undefined };
  const context = {
    state,
    document: { querySelectorAll: () => buttons },
    renderRecurrenceApproval(offer) {
      recurrenceCalls.push(offer);
      requestInvoiceButton.disabled = Boolean(offer?.recurrence);
    }
  };
  return { context, buttons: { loginSubmit, loginCancel, requestInvoiceButton, otherButton }, recurrenceCalls };
}

test("demo setBusy keeps operator login dialog interactive, reference-counts nesting, and preserves recurring gating", async () => {
  const source = await readFile(APP_JS, "utf8");
  const match = source.match(/function setBusy\(isBusy\) \{[\s\S]*?\n\}/);
  assert.ok(match, "setBusy function should exist in apps/demo/public/app.js");
  assert.match(source, /busyCount:\s*0/);

  const { context, buttons, recurrenceCalls } = loadSetBusyHarness();
  vm.runInNewContext(match[0], context);

  context.setBusy(true);
  assert.equal(buttons.loginSubmit.disabled, false);
  assert.equal(buttons.loginCancel.disabled, false);
  assert.equal(buttons.requestInvoiceButton.disabled, true);
  assert.equal(buttons.otherButton.disabled, true);

  // Nested busy call stays busy until outer setBusy(false).
  context.setBusy(true);
  context.setBusy(false);
  assert.equal(buttons.requestInvoiceButton.disabled, true);

  // Loading an unapproved recurring offer during busy keeps requestInvoice disabled after release.
  context.state.offerResponse = { offer: { offer_id: "0x1", recurrence: { interval: "monthly" } } };
  context.setBusy(false);
  assert.equal(buttons.otherButton.disabled, true);
  assert.equal(buttons.requestInvoiceButton.disabled, true);
  assert.equal(recurrenceCalls.length, 1);
  assert.equal(buttons.loginSubmit.disabled, false);
});
