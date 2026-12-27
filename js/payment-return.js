(() => {
  'use strict';

  const yearEl = document.getElementById('pay-year');
  if (yearEl) yearEl.textContent = new Date().getFullYear();

  const root = document.getElementById('pay-return-root');
  const params = new URLSearchParams(window.location.search);
  const payRef = (params.get('pay_ref') || params.get('txn') || '').trim();
  const providerParam = (params.get('provider') || '').trim();

  let pollTimer = null;
  let pollCount = 0;
  const MAX_POLLS = 15;

  function esc(val) {
    const d = document.createElement('div');
    d.textContent = val == null ? '' : String(val);
    return d.innerHTML;
  }

  function renderMissingRef() {
    root.innerHTML = `
      <div class="pay-return-head pay-return-head--expired">
        <p class="kicker">De Palms Reservations</p>
        <h1 class="display pay-return-title">Payment reference missing.</h1>
      </div>
      <div class="pay-return-body">
        <div class="pay-notice pay-notice--danger">
          No payment reference was provided in the link. Return to the De Palms website to view or start your booking.
        </div>
        <div class="pay-actions">
          <a class="button" href="/">Return to De Palms Hotel <span>↗</span></a>
        </div>
      </div>
    `;
  }

  function renderError(msg) {
    root.innerHTML = `
      <div class="pay-return-head pay-return-head--failed">
        <p class="kicker">De Palms Reservations</p>
        <h1 class="display pay-return-title">Unable to verify status.</h1>
      </div>
      <div class="pay-return-body">
        <div class="pay-notice pay-notice--danger">${esc(msg)}</div>
        <div class="pay-actions">
          <button type="button" class="button" id="pay-retry-fetch">Try Again <span>↻</span></button>
          <a class="pay-btn-secondary" href="/">Back to Hotel</a>
        </div>
      </div>
    `;
    const btn = document.getElementById('pay-retry-fetch');
    if (btn) btn.addEventListener('click', () => loadStatus(true));
  }

  function buildSummaryHtml(data) {
    const res = data.reservation || {};
    const bookingRef = res.bookingReference || '';
    const providerLabel = (data.provider || providerParam || 'Online Gateway').toUpperCase();

    return `
      <div class="pay-summary-grid">
        ${
          bookingRef
            ? `<div>
                <span class="pay-field-label">BOOKING REFERENCE</span>
                <span class="pay-field-val">${esc(bookingRef)}</span>
              </div>`
            : ''
        }
        <div>
          <span class="pay-field-label">PAYMENT REFERENCE</span>
          <span class="pay-field-val">${esc(data.merchantTxnRef || payRef)}</span>
        </div>
        ${
          data.receiptNumber
            ? `<div>
                <span class="pay-field-label">RECEIPT NUMBER</span>
                <span class="pay-field-val">${esc(data.receiptNumber)}</span>
              </div>`
            : ''
        }
        <div>
          <span class="pay-field-label">GATEWAY</span>
          <span class="pay-field-val">${esc(providerLabel)}</span>
        </div>
        ${
          res.formattedTotalAmount
            ? `<div>
                <span class="pay-field-label">RESERVATION TOTAL</span>
                <span class="pay-field-val">${esc(res.formattedTotalAmount)}</span>
              </div>`
            : ''
        }
        ${
          res.formattedBalanceRemaining && res.balanceRemaining > 0
            ? `<div>
                <span class="pay-field-label">BALANCE REMAINING</span>
                <span class="pay-field-val">${esc(res.formattedBalanceRemaining)}</span>
              </div>`
            : ''
        }
      </div>
      <div class="pay-total-row">
        <span>AMOUNT PAID</span>
        <span>${esc(data.formattedAmountPaid || res.formattedAmountPaid || '₦0')}</span>
      </div>
    `;
  }

  function renderStatus(data) {
    const payStatus = String(data.status || 'pending').toLowerCase();
    const res = data.reservation || null;
    const resStatus = String(res?.status || '').toLowerCase();
    const bookingRef = res?.bookingReference || '';

    // 1. Confirmed / Paid
    if (payStatus === 'successful' || (resStatus === 'confirmed' && res?.balanceRemaining === 0)) {
      stopPolling();
      root.innerHTML = `
        <div class="pay-return-head pay-return-head--confirmed">
          <div class="pay-return-status-row">
            <p class="kicker">Payment Confirmed</p>
            <span class="pay-return-badge">CONFIRMED</span>
          </div>
          <h1 class="display pay-return-title">Your stay is confirmed.</h1>
        </div>
        <div class="pay-return-body">
          <div class="pay-notice">
            Your payment has been verified by De Palms Hotel. Your official confirmation email and receipt have been sent.
          </div>
          ${buildSummaryHtml(data)}
          <div class="pay-actions">
            <a class="button" href="/">Return to De Palms Hotel <span>↗</span></a>
            <a class="pay-btn-secondary" href="tel:+2349153111592">Call Front Desk</a>
          </div>
        </div>
      `;
      return;
    }

    // 2. Cancelled / Expired
    if (resStatus === 'cancelled' || resStatus === 'expired') {
      stopPolling();
      const label = resStatus === 'expired' ? 'Reservation Expired' : 'Reservation Cancelled';
      root.innerHTML = `
        <div class="pay-return-head pay-return-head--expired">
          <div class="pay-return-status-row">
            <p class="kicker">${esc(label)}</p>
            <span class="pay-return-badge pay-return-badge--danger">${esc(resStatus.toUpperCase())}</span>
          </div>
          <h1 class="display pay-return-title">${esc(label)}.</h1>
        </div>
        <div class="pay-return-body">
          <div class="pay-notice pay-notice--danger">
            This reservation is no longer active. Please start a fresh availability check on the hotel website.
          </div>
          ${buildSummaryHtml(data)}
          <div class="pay-actions">
            <a class="button" href="/#rooms">Check Availability Again <span>↗</span></a>
          </div>
        </div>
      `;
      return;
    }

    // 3. Payment Failed
    if (payStatus === 'failed' || payStatus === 'declined' || payStatus === 'cancelled') {
      stopPolling();
      root.innerHTML = `
        <div class="pay-return-head pay-return-head--failed">
          <div class="pay-return-status-row">
            <p class="kicker">Payment Failed</p>
            <span class="pay-return-badge pay-return-badge--danger">FAILED</span>
          </div>
          <h1 class="display pay-return-title">Payment could not be completed.</h1>
        </div>
        <div class="pay-return-body">
          <div class="pay-notice pay-notice--danger" id="pay-retry-notice">
            Your transaction was not successful. Click retry below to generate a fresh payment link for your reservation.
          </div>
          ${buildSummaryHtml(data)}
          <div class="pay-actions">
            ${bookingRef ? '<button type="button" class="button" id="pay-retry-btn">Retry Payment <span>→</span></button>' : ''}
            <button type="button" class="pay-btn-secondary" id="pay-manual-refresh">Check Status ↻</button>
            <a class="pay-btn-secondary" href="/">Back to Hotel</a>
          </div>
        </div>
      `;
      wireDynamicHandlers(bookingRef, data.provider || providerParam);
      return;
    }

    // 4. Pending / Verifying
    root.innerHTML = `
      <div class="pay-return-head pay-return-head--processing">
        <div class="pay-return-status-row">
          <p class="kicker">Verifying Payment</p>
          <span class="pay-return-badge pay-return-badge--warn">${esc((payStatus || 'PROCESSING').toUpperCase())}</span>
        </div>
        <h1 class="display pay-return-title">Verifying your payment…</h1>
      </div>
      <div class="pay-return-body">
        <div class="pay-notice pay-notice--warn">
          <strong>Please do not pay again</strong> while our server confirms your transaction. This page refreshes automatically.
        </div>
        ${buildSummaryHtml(data)}
        <div class="pay-actions">
          <button type="button" class="button" id="pay-manual-refresh">Refresh Status <span>↻</span></button>
          <a class="pay-btn-secondary" href="/">Back to Hotel</a>
        </div>
      </div>
    `;
    wireDynamicHandlers(bookingRef, data.provider || providerParam);
    schedulePoll();
  }

  function wireDynamicHandlers(bookingRef, provider) {
    const refreshBtn = document.getElementById('pay-manual-refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => loadStatus(true));
    }

    const retryBtn = document.getElementById('pay-retry-btn');
    if (retryBtn && bookingRef) {
      retryBtn.addEventListener('click', async () => {
        retryBtn.disabled = true;
        retryBtn.textContent = 'Generating fresh payment link…';
        try {
          const res = await fetch('/api/payments/create-link', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ bookingReference: bookingRef, provider: provider || undefined }),
          });
          const payload = await res.json();
          if (!res.ok || !payload?.paymentLink?.checkoutUrl) {
            throw new Error(payload.error || 'Could not generate a new payment link.');
          }
          window.location.href = payload.paymentLink.checkoutUrl;
        } catch (err) {
          retryBtn.disabled = false;
          retryBtn.innerHTML = 'Retry Payment <span>→</span>';
          const notice = document.getElementById('pay-retry-notice');
          if (notice) notice.textContent = err.message;
        }
      });
    }
  }

  function schedulePoll() {
    if (pollTimer || pollCount >= MAX_POLLS) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      pollCount++;
      loadStatus(false);
    }, 4000);
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  async function loadStatus(isManual) {
    if (isManual) stopPolling();
    try {
      const res = await fetch(`/api/payments/${encodeURIComponent(payRef)}/status?_t=${Date.now()}`, {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Server returned ${res.status}`);
      renderStatus(data);
    } catch (err) {
      renderError(err.message);
    }
  }

  if (!payRef) {
    renderMissingRef();
  } else {
    loadStatus(false);
  }
})();
