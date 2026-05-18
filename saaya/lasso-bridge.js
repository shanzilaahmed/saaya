/* ============================================================
   Lasso bridge — Saaya × Lasso
   --------------------------------------------------------------
   Watches the Saaya checkout, fires a /api/abandon POST to the
   Lasso backend when the customer drops out. Ports the four
   detection triggers from the team's snippet:

     - exit_intent : mouse leaves viewport at the top edge
     - tab_hidden  : visibilitychange → hidden, 4s grace
     - page_hide   : pagehide fires (real close/navigate) — instant
     - idle        : 60s with no user input after we have a phone

   Also still listens to Saaya's own `session.abandoned` event for
   the in-app-navigation case (router-driven abandonment).

   Configure: window.LASSO_ENDPOINT = '...' BEFORE this loads.
   Debug:     window.LASSO_DEBUG = true.
   ============================================================ */
(function () {
  var ENDPOINT = window.LASSO_ENDPOINT || 'http://localhost:8000/api/abandon';
  var DEBUG = !!window.LASSO_DEBUG;

  /* Demo-grade timings (mirror snippet/src/exit-intent.ts). */
  var HIDDEN_GRACE_MS = 4000;
  var IDLE_MS = 60000;

  /* Saaya step → Lasso exit_point enum. */
  var STEP_TO_EXIT = {
    1: 'cart',
    2: 'cart',
    3: 'address',
    4: 'shipping_review',
    5: 'payment',
  };

  /* Mutable state of the most recent snapshot, populated by Saaya's event
     stream. Refreshed on every `saaya:event` so the abandonment handler
     always has the latest cart/contact at fire time. */
  var latest = {
    posted: false,
    step: 1,
    stepName: null,
    enteredAt: Date.now(),
    snapshot: null,    // populated by 'session.abandoned' or set on every step
    inCheckout: false,
  };

  function clean(s) { return (s == null) ? '' : ('' + s).trim(); }

  function dlog() {
    if (!DEBUG) return;
    var args = ['[lasso-bridge]'].concat(Array.prototype.slice.call(arguments));
    console.log.apply(console, args);
  }

  function mapPayload(reason, partial) {
    var meta = partial || {};
    var snap = meta.snapshot || latest.snapshot || {};
    var contact = snap.contact || {};
    var address = snap.address || {};
    var shipping = snap.shipping || { amount: 0 };

    var fullName = [contact.firstName, contact.lastName].map(clean).filter(Boolean).join(' ');
    var phoneCC = clean(contact.phoneCC);
    var phoneRaw = clean(contact.phone).replace(/\s+/g, '');
    var phone = phoneCC && phoneRaw ? (phoneCC + phoneRaw) : phoneRaw;

    var step = meta.step || latest.step;
    var stepName = meta.stepName || latest.stepName;

    var secondsOnStep = meta.secondsOnStep != null
      ? meta.secondsOnStep
      : Math.round((Date.now() - latest.enteredAt) / 1000);
    var secondsIdle = meta.secondsIdle != null
      ? meta.secondsIdle
      : 0;
    var secondsTotal = meta.secondsTotal != null
      ? meta.secondsTotal
      : secondsOnStep;

    return {
      customer: {
        name: fullName,
        phone: phone,
        email: clean(contact.email),
      },
      cart: {
        items: (snap.items || []).map(function (it) {
          return {
            id: it.productId,
            name: it.name,
            price: it.price,
            qty: it.qty,
            customization: it.customization || null,
            collection: it.collection || null,
            type: it.type || null,
          };
        }),
        subtotal: snap.subtotal || 0,
        shipping: shipping.amount || 0,
        total: snap.total || 0,
      },
      signals: {
        exitPoint: STEP_TO_EXIT[step] || 'cart',
        stepNumber: step,
        stepName: stepName,
        timeInCheckout: secondsOnStep,
        secondsIdle: secondsIdle,
        totalSessionTime: secondsTotal,
        reason: reason,
        shippingCostShock: false,
        discountCodeFailed: false,
        trustHesitation: false,
        returningVisitor: false,
      },
      saaya: {
        country: address.country || null,
        city: address.city || null,
        province: address.province || null,
        addressLine1: address.line1 || null,
        postal: address.postal || null,
        paymentMethod: snap.payment || null,
        promoApplied: snap.promoApplied || null,
        deposit: snap.deposit || null,
        shippingName: shipping.name || null,
        shippingDays: shipping.days || null,
        shippingIsFinal: !!shipping.isFinal,
      },
      timestamp: new Date().toISOString(),
    };
  }

  function send(payload) {
    var body = JSON.stringify(payload);
    if (navigator.sendBeacon) {
      try {
        var blob = new Blob([body], { type: 'application/json' });
        var ok = navigator.sendBeacon(ENDPOINT, blob);
        dlog('sendBeacon →', ENDPOINT, ok ? 'queued' : 'failed');
        if (ok) return;
      } catch (e) {
        dlog('sendBeacon threw', e);
      }
    }
    fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body,
      keepalive: true,
      mode: 'cors',
    }).then(function (r) { dlog('fetch →', r.status); })
      .catch(function (e) { dlog('fetch failed', e); });
  }

  function fireAbandon(reason, meta) {
    if (latest.posted) {
      dlog('skip — already posted (reason:', reason, ')');
      return;
    }
    if (!latest.inCheckout) {
      dlog('skip — not in checkout (reason:', reason, ')');
      return;
    }
    /* Require at least a phone number to make calling possible. */
    var snap = (meta && meta.snapshot) || latest.snapshot || {};
    var contact = snap.contact || {};
    if (!clean(contact.phone)) {
      dlog('skip — no phone captured yet (reason:', reason, ')');
      return;
    }
    latest.posted = true;
    try {
      var payload = mapPayload(reason, meta);
      dlog('FIRE [' + reason + ']', payload);
      send(payload);
    } catch (err) {
      console.warn('[lasso-bridge] failed to map/send', err);
    }
  }

  /* ── Snapshot tracker — listens to Saaya event stream ────────────── */
  window.addEventListener('saaya:event', function (e) {
    var ev = e.detail || {};
    var meta = ev.meta || {};

    if (ev.type === 'view.checkout') {
      latest.inCheckout = true;
      latest.enteredAt = Date.now();
      latest.posted = false;     // re-arm for a fresh session
    }

    if (ev.type === 'step.reached' && meta.step) {
      latest.step = meta.step;
      latest.stepName = meta.stepName || null;
      latest.enteredAt = Date.now();
    }

    if (ev.type === 'session.abandoned') {
      /* Saaya's own abandonment signal (covers in-app-navigation). The
         payload already includes a full snapshot — use it directly. */
      latest.snapshot = meta.snapshot || latest.snapshot;
      fireAbandon(meta.reason || 'saaya-event', meta);
    }

    /* Saaya emits a `snapshot` field on session.abandoned only. For all
       other events, the bridge has to assemble its own snapshot from the
       running cart/contact state via the saaya React refs we don't have
       direct access to here. Workaround: rely on the snapshot Saaya sends
       in session.abandoned, plus the most-recent step info above. For the
       generic triggers below (exit_intent, tab_hidden, idle, page_hide)
       we may not yet have a snapshot — in that case the bridge waits for
       Saaya to emit session.abandoned which will provide the snapshot. */
  });

  /* ── Trigger 1: exit_intent (mouse leaves top of viewport) ──────── */
  document.addEventListener('mouseout', function (e) {
    if (!latest.inCheckout) return;
    /* Only the upper edge of the viewport — most exit-intent libraries
       use clientY <= 0 with no relatedTarget. */
    if (e.clientY > 0) return;
    if (e.relatedTarget || e.toElement) return;
    /* Tab/window blur to dev tools shouldn't fire. */
    if (e.target && e.target.nodeName && e.target.nodeName.toLowerCase() === 'html' === false) {
      // some browsers fire from html only when mouse truly leaves
    }
    dlog('exit-intent detected');
    fireAbandon('exit_intent');
  });

  /* ── Trigger 2: tab_hidden (4s grace) ─────────────────────────── */
  var hiddenTimer = null;
  document.addEventListener('visibilitychange', function () {
    if (!latest.inCheckout) return;
    if (document.visibilityState === 'hidden') {
      dlog('tab hidden — arming 4s timer');
      if (hiddenTimer) clearTimeout(hiddenTimer);
      hiddenTimer = setTimeout(function () {
        dlog('tab still hidden after grace — firing');
        fireAbandon('tab_hidden');
      }, HIDDEN_GRACE_MS);
    } else {
      if (hiddenTimer) {
        dlog('tab visible again — cancelling timer');
        clearTimeout(hiddenTimer);
        hiddenTimer = null;
      }
    }
  });

  /* ── Trigger 3: page_hide (real close/navigate, instant) ────────── */
  window.addEventListener('pagehide', function () {
    if (!latest.inCheckout) return;
    dlog('pagehide — firing immediately');
    fireAbandon('page_hide');
  });
  window.addEventListener('beforeunload', function () {
    if (!latest.inCheckout) return;
    dlog('beforeunload — firing immediately');
    fireAbandon('beforeunload');
  });

  /* ── Trigger 4: idle (60s after we have a phone) ─────────────── */
  var idleTimer = null;
  function resetIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    if (!latest.inCheckout) return;
    idleTimer = setTimeout(function () {
      dlog('idle 60s — firing');
      fireAbandon('idle');
    }, IDLE_MS);
  }
  ['pointermove', 'keydown', 'click', 'scroll', 'touchstart'].forEach(function (evt) {
    window.addEventListener(evt, resetIdle, { passive: true });
  });
  resetIdle();

  /* Reset the bridge state if a new checkout session begins. */
  window.addEventListener('saaya:event', function (e) {
    if (e.detail && e.detail.type === 'view.checkout') {
      latest.posted = false;
    }
  });

  dlog('armed → ' + ENDPOINT);
})();
