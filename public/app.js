const state = {
  user: null,
  products: [],
  cart: JSON.parse(localStorage.getItem("ofss_cart") || "[]"),
  couponCode: localStorage.getItem("ofss_coupon") || "",
  activeCategory: "All",
  pendingLoginToken: "",
  pendingRegIdentifier: "",
  pendingResetIdentifier: "",
  checkoutDraft: {},
  checkoutIdempotencyKey: null,
  pendingReconcileTx: null,
  cancelOrderId: null,
  activeInvoiceOrder: null,
  pricingPreview: null,
};

const $ = (id) => document.getElementById(id);

function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function money(n) {
  return `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function showToast(msg, type = "info") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  $("toastContainer").appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function setBanner(elId, msg, type = "error") {
  const el = $(elId);
  if (!msg) {
    el.className = "alert hidden";
    el.textContent = "";
    return;
  }
  el.className = `alert ${type}`;
  el.textContent = msg;
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// ---------------- Navigation & Modals ----------------

function switchView(view) {
  $("viewShop").classList.toggle("hidden", view !== "shop");
  $("viewOrders").classList.toggle("hidden", view !== "orders");
  document.querySelectorAll(".nav-pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === view);
  });
  if (view === "orders") loadOrders();
}

function openModal(id) {
  $(id).classList.remove("hidden");
}

function closeModal(id) {
  $(id).classList.add("hidden");
}

function openCartDrawer(open = true) {
  $("cartDrawer").classList.toggle("hidden", !open);
  if (open) renderCart();
}

// ---------------- Auth & OTP (SRS 3.2.1 & Data Dictionary login_payload) ----------------

async function refreshSession() {
  const { user } = await api("/api/auth/me");
  state.user = user;
  renderAuthControls();
}

function renderAuthControls() {
  const box = $("authControls");
  if (!state.user) {
    box.innerHTML = `<button class="btn btn-primary btn-sm" id="openAuthBtn">Sign In</button>`;
    $("openAuthBtn").onclick = () => openAuthModal("login");
    return;
  }
  box.innerHTML = `
    <span class="user-pill">
      <span>${esc(state.user.name)}</span>
      <button class="link-btn" id="signOutBtn">Sign Out</button>
    </span>
  `;
  $("signOutBtn").onclick = async () => {
    await api("/api/auth/logout", { method: "POST" });
    state.user = null;
    renderAuthControls();
    switchView("shop");
    showToast("Signed out of OFSS.", "info");
  };
}

function resetLoginOtpStep() {
  state.pendingLoginToken = "";
  $("loginOtpInput").value = "";
  $("loginForm").classList.remove("hidden");
  $("loginOtpForm").classList.add("hidden");
}

function openAuthModal(tab = "login") {
  setBanner("loginBanner", "");
  setBanner("registerBanner", "");
  setBanner("resetBanner", "");
  resetLoginOtpStep();
  switchAuthTab(tab);
  openModal("authModal");
}

function switchAuthTab(tab) {
  document.querySelectorAll("[data-auth-tab]").forEach((b) => {
    b.classList.toggle("active", b.dataset.authTab === tab);
  });
  if (tab !== "login") {
    resetLoginOtpStep();
  }
  $("loginPanel").classList.toggle("hidden", tab !== "login");
  $("registerPanel").classList.toggle("hidden", tab !== "register");
  $("resetPanel").classList.toggle("hidden", tab !== "reset");
}

// ---------------- Catalogue & Filters (products_table) ----------------

async function loadProducts() {
  const params = new URLSearchParams({
    q: $("searchInput").value.trim(),
    category: state.activeCategory,
    occasion: $("occasionFilter").value,
    flower_type: $("flowerFilter").value,
    colour: $("colourFilter").value,
    max_price: $("budgetSlider").value,
  });
  const { products } = await api(`/api/products?${params.toString()}`);
  state.products = products;
  renderProducts();
}

function statusClass(stockStatus) {
  if (stockStatus === "Out of Stock") return "Out";
  if (stockStatus === "Low in Stock") return "Low";
  return "Available";
}

function renderProducts() {
  const grid = $("productGrid");
  $("resultCount").textContent = `Showing ${state.products.length} floral arrangement${state.products.length === 1 ? "" : "s"}`;

  if (state.products.length === 0) {
    grid.innerHTML = `<div class="card">No flowers matched your search/filter criteria. Try resetting filters.</div>`;
    return;
  }

  grid.innerHTML = state.products
    .map((p) => {
      const out = p.stock_status === "Out of Stock" || p.stock <= 0;
      const sc = statusClass(p.stock_status);
      return `
      <article class="product-card">
        <div class="prod-media">
          <img src="${esc(p.image_url)}" alt="${esc(p.name)}" />
          <span class="status-tag ${sc}">${esc(p.stock_status)}</span>
        </div>
        <div class="prod-body">
          <div class="prod-kicker">
            <span>${esc(p.category)} • ${esc(p.occasion)}</span>
            <span>★ ${esc(p.avg_rating)} (${esc(p.review_count)})</span>
          </div>
          <h3 class="prod-title" data-detail-id="${p.product_id}">${esc(p.name)}</h3>
          <p class="muted">${esc(p.size)} • ${esc(p.colour)} ${esc(p.flower_type)}</p>
          <div class="prod-price-row">
            <span class="price">${money(p.price)}</span>
            <span class="muted">${p.stock} in stock</span>
          </div>
          <div class="prod-actions">
            <button class="btn btn-outline btn-sm" data-detail-id="${p.product_id}">Details &amp; Reviews</button>
            <button class="btn btn-primary btn-sm" data-add-id="${p.product_id}" ${out ? "disabled" : ""}>
              ${out ? "Out of Stock" : "Add to Cart"}
            </button>
          </div>
        </div>
      </article>`;
    })
    .join("");
}

async function openProductDetail(productId) {
  const { product, reviews } = await api(`/api/products/${productId}`);
  const out = product.stock_status === "Out of Stock" || product.stock <= 0;
  $("modalProdTitle").textContent = product.name;

  $("productDetailBody").innerHTML = `
    <div class="detail-grid">
      <img src="${esc(product.image_url)}" alt="${esc(product.name)}" class="detail-img" />
      <div style="display:grid; gap:10px; align-content:start;">
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <span class="status-tag ${statusClass(product.stock_status)}" style="position:static;">${esc(product.stock_status)}</span>
          <span class="muted">${esc(product.category)} • ${esc(product.occasion)} • ${esc(product.colour)}</span>
        </div>
        <p style="margin:0;">${esc(product.description)}</p>
        <div class="price-breakup">
          <div class="price-line"><span>Price</span><strong>${money(product.price)}</strong></div>
          <div class="price-line"><span>Arrangement Size</span><span>${esc(product.size)}</span></div>
          <div class="price-line"><span>Delivery Charge</span><span>${product.delivery_charge === 0 ? "FREE" : money(product.delivery_charge)}</span></div>
          <div class="price-line"><span>Available Stock</span><span>${product.stock} unit(s)</span></div>
        </div>
        <div id="detailStockAlert" class="alert hidden"></div>
        <div style="display:flex; gap:10px; align-items:center;">
          <input type="number" id="detailQtyInput" min="1" value="1" style="width:90px;" ${out ? "disabled" : ""} />
          <button class="btn btn-primary" id="detailAddBtn" ${out ? "disabled" : ""}>
            ${out ? "Currently Out of Stock" : "Add to Shopping Cart"}
          </button>
        </div>
      </div>
    </div>
    <div class="reviews-section">
      <h4 style="margin:14px 0 8px;">Customer Ratings &amp; Reviews (${reviews.length})</h4>
      <div id="detailReviewsList">
        ${
          reviews.length === 0
            ? `<p class="muted">No reviews yet. Be the first to review!</p>`
            : reviews
                .map(
                  (r) => `
              <div class="review-item">
                <strong>${esc(r.user_name)}</strong> — <span>${"★".repeat(r.rating)}${"☆".repeat(5 - r.rating)}</span>
                <p style="margin:4px 0 0;">${esc(r.comment)}</p>
              </div>`
                )
                .join("")
        }
      </div>
      <form id="addReviewForm" style="margin-top:14px; display:grid; gap:8px;">
        <label>Leave Your Feedback</label>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <select id="reviewRating" style="width:140px;">
            <option value="5">5 Stars</option>
            <option value="4">4 Stars</option>
            <option value="3">3 Stars</option>
            <option value="2">2 Stars</option>
            <option value="1">1 Star</option>
          </select>
          <input type="text" id="reviewComment" placeholder="Share your experience with these flowers..." class="grow" required />
          <button type="submit" class="btn btn-outline btn-sm">Submit Review</button>
        </div>
      </form>
    </div>
  `;

  $("detailAddBtn").onclick = () => {
    const qty = Number($("detailQtyInput").value);
    if (!Number.isInteger(qty) || qty <= 0) {
      setBanner("detailStockAlert", "Please enter a valid quantity.", "error");
      return;
    }
    const existing = state.cart.find((i) => i.product_id === product.product_id)?.quantity || 0;
    if (existing + qty > product.stock) {
      setBanner(
        "detailStockAlert",
        `Insufficient stock available. Only ${product.stock} unit(s) in stock.`,
        "error"
      );
      return;
    }
    setBanner("detailStockAlert", "");
    addToCart(product.product_id, qty);
    closeModal("productModal");
    openCartDrawer(true);
  };

  $("addReviewForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!state.user) {
      showToast("Please sign in to submit a product review.", "error");
      openAuthModal("login");
      return;
    }
    try {
      await api(`/api/products/${product.product_id}/reviews`, {
        method: "POST",
        body: JSON.stringify({
          rating: Number($("reviewRating").value),
          comment: $("reviewComment").value,
        }),
      });
      showToast("Thank you! Your review has been published.", "success");
      openProductDetail(product.product_id);
      loadProducts();
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  openModal("productModal");
}

// ---------------- Shopping Cart (SRS 3.2.3.1, 3.2.3.2) ----------------

function saveCart() {
  localStorage.setItem("ofss_cart", JSON.stringify(state.cart));
  localStorage.setItem("ofss_coupon", state.couponCode);
  const totalQty = state.cart.reduce((s, i) => s + i.quantity, 0);
  $("cartCount").textContent = totalQty;
}

function addToCart(productId, qty = 1) {
  const prod = state.products.find((p) => p.product_id === productId);
  if (!prod) return;
  if (prod.stock_status === "Out of Stock" || prod.stock <= 0) {
    showToast(`${prod.name} is Out of Stock.`, "error");
    return;
  }
  const existing = state.cart.find((i) => i.product_id === productId);
  const nextQty = (existing ? existing.quantity : 0) + qty;
  if (nextQty > prod.stock) {
    showToast(`Insufficient stock for ${prod.name}. Only ${prod.stock} left.`, "error");
    return;
  }
  if (existing) existing.quantity = nextQty;
  else state.cart.push({ product_id: productId, quantity: qty });
  saveCart();
  showToast(`Added ${prod.name} to cart.`, "success");
}

function updateCartQty(productId, delta) {
  const item = state.cart.find((i) => i.product_id === productId);
  const prod = state.products.find((p) => p.product_id === productId);
  if (!item) return;
  const next = item.quantity + delta;
  if (next <= 0) {
    state.cart = state.cart.filter((i) => i.product_id !== productId);
  } else if (prod && next > prod.stock) {
    showToast(`Only ${prod.stock} units available for ${prod.name}.`, "error");
    return;
  } else {
    item.quantity = next;
  }
  saveCart();
  renderCart();
}

async function renderCart() {
  saveCart();
  const container = $("cartItemsContainer");
  $("couponInput").value = state.couponCode;

  if (state.cart.length === 0) {
    container.innerHTML = `<p class="muted">Your shopping cart is empty. Browse flowers to begin!</p>`;
    $("cartSummary").innerHTML = "";
    $("proceedCheckoutBtn").disabled = true;
    return;
  }

  $("proceedCheckoutBtn").disabled = false;
  container.innerHTML = state.cart
    .map((item) => {
      const p = state.products.find((x) => x.product_id === item.product_id);
      if (!p) return "";
      return `
      <div class="cart-item">
        <img src="${esc(p.image_url)}" alt="${esc(p.name)}" />
        <div>
          <strong>${esc(p.name)}</strong>
          <div class="muted">${money(p.price)} each</div>
          <div class="qty-controls">
            <button class="qty-btn" data-qty-id="${p.product_id}" data-delta="-1">-</button>
            <span>${item.quantity}</span>
            <button class="qty-btn" data-qty-id="${p.product_id}" data-delta="1">+</button>
            <button class="link-btn" data-remove-id="${p.product_id}" style="margin-left:8px;">Remove</button>
          </div>
        </div>
        <strong>${money(p.price * item.quantity)}</strong>
      </div>`;
    })
    .join("");

  try {
    const preview = await api("/api/orders/preview", {
      method: "POST",
      body: JSON.stringify({
        cart_items: state.cart,
        coupon_code: state.couponCode,
        delivery_slot: $("delSlot")?.value || "Evening (5 PM - 8 PM)",
      }),
    });
    state.pricingPreview = preview;
    $("cartSummary").innerHTML = renderBreakupHtml(preview);
  } catch (err) {
    $("cartSummary").innerHTML = `<div class="alert error">${esc(err.message)}</div>`;
  }
}

function renderBreakupHtml(p) {
  return `
    <div class="price-line"><span>Subtotal</span><span>${money(p.subtotal)}</span></div>
    ${p.discount > 0 ? `<div class="price-line"><span>Coupon (${esc(p.coupon_code)})</span><span>-${money(p.discount)}</span></div>` : ""}
    <div class="price-line"><span>Delivery Charge</span><span>${p.delivery_charge === 0 ? "FREE" : money(p.delivery_charge)}</span></div>
    <div class="price-line"><span>GST (5% — CGST 2.5% + SGST 2.5%)</span><span>${money(p.gst_amount)}</span></div>
    <div class="price-line total"><span>Total Payable</span><span>${money(p.total_amount)}</span></div>
  `;
}

// ---------------- Checkout Wizard (Data Dictionary checkout_payload) ----------------

function startCheckout() {
  if (!state.user) {
    showToast("Please sign in to place your order.", "info");
    openCartDrawer(false);
    openAuthModal("login");
    return;
  }
  if (state.cart.length === 0) return;

  openCartDrawer(false);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  $("delDate").min = new Date().toISOString().slice(0, 10);
  if (!$("delDate").value) $("delDate").value = tomorrow;
  if (!$("recName").value) $("recName").value = state.user.name;
  if (!$("recPhone").value) $("recPhone").value = state.user.mobile || "";

  state.checkoutIdempotencyKey = `chk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  state.pendingReconcileTx = null;
  setBanner("checkoutAlert", "");
  $("reconcileOrderBtn").classList.add("hidden");
  $("refundOrphanBtn").classList.add("hidden");
  showCheckoutStep(1);
  openModal("checkoutModal");
}

function showCheckoutStep(step) {
  [1, 2, 3].forEach((n) => {
    $(`checkoutStep${n}`).classList.toggle("hidden", n !== step);
    $(`wizStep${n}Pill`).classList.toggle("active", n === step);
  });
}

async function prepareOrderReview() {
  const preview = await api("/api/orders/preview", {
    method: "POST",
    body: JSON.stringify({
      cart_items: state.cart,
      coupon_code: state.couponCode,
      delivery_slot: $("delSlot").value,
    }),
  });
  state.pricingPreview = preview;
  const itemsHtml = state.cart
    .map((item) => {
      const p = state.products.find((x) => x.product_id === item.product_id);
      return `<li>${esc(p?.name)} × ${item.quantity} — <strong>${money((p?.price || 0) * item.quantity)}</strong></li>`;
    })
    .join("");

  $("reviewSummaryBox").innerHTML = `
    <div class="card" style="box-shadow:none;">
      <h4>Delivery &amp; Recipient Summary</h4>
      <p><strong>Recipient:</strong> ${esc($("recName").value)} (${esc($("recPhone").value)})</p>
      <p><strong>Address:</strong> ${esc($("recAddress").value)}</p>
      <p><strong>Schedule:</strong> ${esc($("delDate").value)} • ${esc($("delSlot").value)}</p>
      ${$("personalMsg").value ? `<p><strong>Gift Message:</strong> "${esc($("personalMsg").value)}"</p>` : ""}
      <h4 style="margin-top:12px;">Order Items</h4>
      <ul>${itemsHtml}</ul>
      <div class="price-breakup">${renderBreakupHtml(preview)}</div>
    </div>
  `;
  $("paymentTotalsBox").innerHTML = renderBreakupHtml(preview);
}

async function submitCheckoutPayment() {
  const method = document.querySelector('input[name="payMethod"]:checked')?.value || "UPI";
  const simOutcome = $("simOutcome").value;
  setBanner("checkoutAlert", "");

  try {
    // Data Dictionary: checkout_payload {cart_items, recipient_name, delivery_address, delivery_date, gift_message}
    const res = await api("/api/payments/checkout", {
      method: "POST",
      body: JSON.stringify({
        cart_items: state.cart,
        recipient_name: $("recName").value.trim(),
        delivery_address: $("recAddress").value.trim(),
        delivery_date: $("delDate").value,
        gift_message: $("personalMsg").value.trim(),
        recipient_phone: $("recPhone").value.trim(),
        delivery_slot: $("delSlot").value,
        payment_method: method,
        coupon_code: state.couponCode,
        idempotency_key: state.checkoutIdempotencyKey,
        simulate_outcome: simOutcome,
      }),
    });

    state.cart = [];
    state.couponCode = "";
    saveCart();
    closeModal("checkoutModal");
    showToast(res.message, "success");
    await loadProducts();
    switchView("orders");
  } catch (err) {
    setBanner("checkoutAlert", err.message, "error");
    if (err.data?.needs_reconcile && err.data?.tx_ref) {
      state.pendingReconcileTx = err.data.tx_ref;
      $("reconcileOrderBtn").classList.remove("hidden");
      $("refundOrphanBtn").classList.remove("hidden");
    }
  }
}

async function handleReconcile(action) {
  if (!state.pendingReconcileTx) return;
  try {
    const res = await api("/api/payments/reconcile", {
      method: "POST",
      body: JSON.stringify({ tx_ref: state.pendingReconcileTx, action }),
    });
    state.pendingReconcileTx = null;
    $("reconcileOrderBtn").classList.add("hidden");
    $("refundOrphanBtn").classList.add("hidden");
    if (res.refunded) {
      setBanner("checkoutAlert", res.message, "info");
      showToast(res.message, "info");
    } else {
      state.cart = [];
      state.couponCode = "";
      saveCart();
      closeModal("checkoutModal");
      showToast(res.message, "success");
      await loadProducts();
      switchView("orders");
    }
  } catch (err) {
    setBanner("checkoutAlert", err.message, "error");
  }
}

// ---------------- Orders, Tracking, Cancellation & GST Invoice (orders_table) ----------------

async function loadOrders() {
  const list = $("ordersList");
  if (!state.user) {
    list.innerHTML = `<div class="card">Please <button class="link-btn" id="ordersSignInLink">Sign In</button> to view and track your orders.</div>`;
    $("ordersSignInLink").onclick = () => openAuthModal("login");
    return;
  }
  const { orders } = await api("/api/orders");
  if (orders.length === 0) {
    list.innerHTML = `<div class="card">You haven't placed any orders yet. Explore our fresh floral catalogue!</div>`;
    return;
  }

  const stages = ["Confirmed", "Prepared", "Dispatched", "Delivered"];
  list.innerHTML = orders
    .map((o) => {
      const stageIdx = stages.indexOf(o.status);
      const cancelled = o.status === "Cancelled";
      const trackHtml = cancelled
        ? `<div class="track-bar"><div class="track-stage cancelled" style="grid-column:span 4;">Order Cancelled (Refund: ${money(o.refund_amount)}) — ${esc(o.cancel_reason)}</div></div>`
        : `<div class="track-bar">${stages
            .map((s, i) => `<div class="track-stage ${i <= stageIdx ? "done" : ""}">${s}</div>`)
            .join("")}</div>`;

      return `
      <div class="card">
        <div class="order-head">
          <div>
            <strong>${esc(o.order_code)}</strong>
            <div class="muted">Recipient: ${esc(o.recipient_name)} • Delivery: ${esc(o.delivery_date)} (${esc(o.delivery_slot)})</div>
          </div>
          <div style="text-align:right;">
            <strong>${money(o.total_amount)}</strong>
            <div class="muted">${esc(o.payment_method)} (${esc(o.payment_status)})</div>
          </div>
        </div>
        ${trackHtml}
        <div class="muted" style="margin-bottom:10px;">
          Items: ${o.items.map((it) => `${esc(it.product_name)} × ${it.quantity}`).join(", ")}
          • Delivery Staff: <strong>${esc(o.delivery_staff)}</strong>
          ${o.gift_message ? ` • Gift Message: "${esc(o.gift_message)}"` : ""}
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn btn-outline btn-sm" data-invoice-id="${o.order_id}">View &amp; Download GST Invoice</button>
          ${
            !cancelled && o.status !== "Delivered"
              ? `<button class="btn btn-danger btn-sm" data-cancel-id="${o.order_id}">Cancel Order &amp; Refund</button>`
              : ""
          }
        </div>
      </div>`;
    })
    .join("");

  list.querySelectorAll("[data-invoice-id]").forEach((btn) => {
    btn.onclick = () => openInvoiceModal(orders.find((o) => o.order_id === Number(btn.dataset.invoiceId)));
  });
  list.querySelectorAll("[data-cancel-id]").forEach((btn) => {
    btn.onclick = () => {
      state.cancelOrderId = Number(btn.dataset.cancelId);
      openModal("cancelModal");
    };
  });
}

function buildInvoiceHtml(o) {
  const cgst = (o.gst_amount / 2).toFixed(2);
  const sgst = (o.gst_amount / 2).toFixed(2);
  const rows = o.items
    .map(
      (i) =>
        `<tr><td>${esc(i.product_name)}</td><td>${i.quantity}</td><td>${money(i.unit_price)}</td><td>${money(i.line_total)}</td></tr>`
    )
    .join("");
  return `
    <div style="font-family:sans-serif; padding:12px;">
      <div style="display:flex; justify-content:space-between; border-bottom:2px solid #1E4D3B; padding-bottom:10px;">
        <div><h2 style="margin:0; color:#1E4D3B;">FloraCraft — Online Florist Shop</h2><small>Techno Main Salt Lake, Kolkata</small></div>
        <div style="text-align:right;"><strong>Tax Invoice</strong><br/>Order: ${esc(o.order_code)}<br/>Date: ${esc(o.created_at.slice(0, 10))}</div>
      </div>
      <p style="margin:12px 0;"><strong>Deliver To:</strong> ${esc(o.recipient_name)} (${esc(o.recipient_phone)})<br/>${esc(o.delivery_address)}<br/><strong>Slot:</strong> ${esc(o.delivery_date)} — ${esc(o.delivery_slot)}</p>
      <table border="1" cellspacing="0" cellpadding="8" style="width:100%; border-collapse:collapse; border-color:#ddd;">
        <thead style="background:#f3eee5;"><tr><th>Floral Item</th><th>Qty</th><th>Unit Price</th><th>Line Total</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div style="margin-top:12px; text-align:right;">
        <div>Subtotal: ${money(o.subtotal)}</div>
        <div>Discount: -${money(o.discount)}</div>
        <div>Delivery Charge: ${money(o.delivery_charge)}</div>
        <div>CGST (2.5%): ₹${cgst} | SGST (2.5%): ₹${sgst}</div>
        <h3 style="color:#1E4D3B; margin-top:6px;">Grand Total: ${money(o.total_amount)} (${esc(o.payment_status)})</h3>
      </div>
    </div>`;
}

function openInvoiceModal(order) {
  state.activeInvoiceOrder = order;
  $("invoiceModalBody").innerHTML = buildInvoiceHtml(order);
  openModal("invoiceModal");
}

function downloadInvoiceFile() {
  const o = state.activeInvoiceOrder;
  if (!o) return;
  const fullHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Invoice ${o.order_code}</title></head><body>${buildInvoiceHtml(o)}</body></html>`;
  const blob = new Blob([fullHtml], { type: "text/html" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `Invoice-${o.order_code}.html`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function updateHealthBadge(services) {
  const degraded = services.paymentGateway !== "Operational" || services.deliveryService !== "Operational";
  const badge = $("healthBadge");
  badge.classList.toggle("degraded", degraded);
  badge.innerHTML = `<span class="dot"></span> ${degraded ? "Service Alert" : "System Online"}`;
}

// ---------------- Event Listeners & Init ----------------

function bindEvents() {
  document.querySelectorAll("[data-view]").forEach((b) => {
    b.onclick = () => switchView(b.dataset.view);
  });
  $("supportOrdersBtn").onclick = () => switchView("orders");
  $("refreshOrdersBtn").onclick = loadOrders;

  document.querySelectorAll("[data-close]").forEach((el) => {
    el.onclick = () => closeModal(el.dataset.close);
  });

  $("openCartBtn").onclick = () => openCartDrawer(true);
  $("closeCartBtn").onclick = () => openCartDrawer(false);
  $("cartBackdrop").onclick = () => openCartDrawer(false);

  // Filters
  $("categoryPills").onclick = (e) => {
    const pill = e.target.closest("[data-category]");
    if (!pill) return;
    state.activeCategory = pill.dataset.category;
    document.querySelectorAll(".cat-pill").forEach((p) => p.classList.toggle("active", p === pill));
    loadProducts();
  };
  $("searchBtn").onclick = loadProducts;
  $("searchInput").onkeydown = (e) => {
    if (e.key === "Enter") loadProducts();
  };
  ["occasionFilter", "flowerFilter", "colourFilter"].forEach((id) => {
    $(id).onchange = loadProducts;
  });
  $("budgetSlider").oninput = () => {
    $("budgetValue").textContent = `₹${Number($("budgetSlider").value).toLocaleString("en-IN")}`;
    loadProducts();
  };
  $("clearFiltersBtn").onclick = () => {
    $("searchInput").value = "";
    state.activeCategory = "All";
    document.querySelectorAll(".cat-pill").forEach((p) => p.classList.toggle("active", p.dataset.category === "All"));
    $("occasionFilter").value = "All";
    $("flowerFilter").value = "All";
    $("colourFilter").value = "All";
    $("budgetSlider").value = 3000;
    $("budgetValue").textContent = "₹3,000";
    loadProducts();
  };

  // Product grid delegation
  $("productGrid").onclick = (e) => {
    const det = e.target.closest("[data-detail-id]");
    if (det) return openProductDetail(Number(det.dataset.detailId));
    const add = e.target.closest("[data-add-id]");
    if (add) addToCart(Number(add.dataset.addId), 1);
  };

  // Cart drawer delegation
  $("cartItemsContainer").onclick = (e) => {
    const qtyBtn = e.target.closest("[data-qty-id]");
    if (qtyBtn) return updateCartQty(Number(qtyBtn.dataset.qtyId), Number(qtyBtn.dataset.delta));
    const remBtn = e.target.closest("[data-remove-id]");
    if (remBtn) {
      state.cart = state.cart.filter((i) => i.product_id !== Number(remBtn.dataset.removeId));
      saveCart();
      renderCart();
    }
  };

  $("applyCouponBtn").onclick = () => {
    state.couponCode = $("couponInput").value.trim().toUpperCase();
    renderCart();
  };
  $("proceedCheckoutBtn").onclick = startCheckout;

  // Auth modal tabs & forms
  document.querySelectorAll("[data-auth-tab]").forEach((btn) => {
    btn.onclick = () => switchAuthTab(btn.dataset.authTab);
  });
  $("fillCustomerBtn").onclick = () => {
    $("loginIdentifier").value = "customer@florashop.com";
    $("loginPassword").value = "password123";
  };

  $("loginForm").onsubmit = async (e) => {
    e.preventDefault();
    setBanner("loginBanner", "");
    try {
      // Data Dictionary: login_payload {email, password}
      const res = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          email: $("loginIdentifier").value,
          password: $("loginPassword").value,
        }),
      });
      if (res.requires_otp) {
        state.pendingLoginToken = res.login_token;
        $("loginForm").classList.add("hidden");
        $("loginOtpForm").classList.remove("hidden");
        $("loginOtpInput").value = "";
        $("loginOtpInput").focus();
        setBanner("loginBanner", res.message, "success");
        return;
      }
      if (res.user?.role === "admin") {
        await api("/api/auth/logout", { method: "POST" });
        setBanner("loginBanner", "Administrator accounts must sign in through the separate Admin Backend Panel (/admin).", "error");
        return;
      }
      state.user = res.user;
      renderAuthControls();
      closeModal("authModal");
      showToast(res.message, "success");
    } catch (err) {
      setBanner("loginBanner", err.message, "error");
      if (err.data?.locked) {
        const link = document.createElement("button");
        link.type = "button";
        link.className = "link-btn";
        link.style.display = "block";
        link.style.marginTop = "6px";
        link.textContent = "Reset Password via OTP ->";
        link.onclick = () => {
          $("resetIdentifier").value = $("loginIdentifier").value;
          switchAuthTab("reset");
        };
        $("loginBanner").appendChild(link);
      } else if (err.data?.unverified && err.data?.email) {
        const link = document.createElement("button");
        link.type = "button";
        link.className = "link-btn";
        link.style.display = "block";
        link.style.marginTop = "6px";
        link.textContent = "Resend Email OTP & Verify Registration ->";
        link.onclick = async () => {
          state.pendingRegIdentifier = err.data.email;
          switchAuthTab("register");
          $("verifyOtpForm").classList.remove("hidden");
          try {
            const resendRes = await api("/api/auth/resend-otp", {
              method: "POST",
              body: JSON.stringify({ purpose: "register", email: state.pendingRegIdentifier }),
            });
            setBanner("registerBanner", resendRes.message, "success");
            $("regOtpInput").focus();
          } catch (resendErr) {
            setBanner("registerBanner", resendErr.message, "error");
          }
        };
        $("loginBanner").appendChild(link);
      }
    }
  };

  $("loginOtpForm").onsubmit = async (e) => {
    e.preventDefault();
    setBanner("loginBanner", "");
    try {
      const res = await api("/api/auth/verify-login-otp", {
        method: "POST",
        body: JSON.stringify({
          login_token: state.pendingLoginToken,
          otp: $("loginOtpInput").value,
        }),
      });
      if (res.user?.role === "admin") {
        await api("/api/auth/logout", { method: "POST" });
        resetLoginOtpStep();
        setBanner("loginBanner", "Administrator accounts must sign in through the separate Admin Backend Panel (/admin).", "error");
        return;
      }
      state.user = res.user;
      resetLoginOtpStep();
      renderAuthControls();
      closeModal("authModal");
      showToast(res.message, "success");
    } catch (err) {
      if (err.data?.expired) {
        resetLoginOtpStep();
      }
      setBanner("loginBanner", err.message, "error");
    }
  };

  $("backToLoginBtn").onclick = () => {
    resetLoginOtpStep();
    setBanner("loginBanner", "");
  };

  $("resendLoginOtpBtn").onclick = async () => {
    setBanner("loginBanner", "");
    try {
      const res = await api("/api/auth/resend-otp", {
        method: "POST",
        body: JSON.stringify({
          purpose: "login",
          login_token: state.pendingLoginToken,
        }),
      });
      setBanner("loginBanner", res.message, "success");
    } catch (err) {
      if (err.data?.expired) {
        resetLoginOtpStep();
      }
      setBanner("loginBanner", err.message, "error");
    }
  };

  $("registerForm").onsubmit = async (e) => {
    e.preventDefault();
    setBanner("registerBanner", "");
    try {
      const res = await api("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          name: $("regName").value,
          email: $("regEmail").value,
          mobile: $("regMobile").value,
          password: $("regPassword").value,
        }),
      });
      state.pendingRegIdentifier = res.email;
      $("verifyOtpForm").classList.remove("hidden");
      $("regOtpInput").value = "";
      $("regOtpInput").focus();
      setBanner("registerBanner", res.message, "success");
    } catch (err) {
      setBanner("registerBanner", err.message, "error");
    }
  };

  $("resendRegOtpBtn").onclick = async () => {
    setBanner("registerBanner", "");
    try {
      const res = await api("/api/auth/resend-otp", {
        method: "POST",
        body: JSON.stringify({
          purpose: "register",
          email: state.pendingRegIdentifier || $("regEmail").value,
        }),
      });
      setBanner("registerBanner", res.message, "success");
    } catch (err) {
      setBanner("registerBanner", err.message, "error");
    }
  };

  $("verifyOtpForm").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const res = await api("/api/auth/verify-otp", {
        method: "POST",
        body: JSON.stringify({
          email: state.pendingRegIdentifier,
          otp: $("regOtpInput").value,
        }),
      });
      state.user = res.user;
      $("regOtpInput").value = "";
      $("verifyOtpForm").classList.add("hidden");
      renderAuthControls();
      closeModal("authModal");
      showToast(res.message, "success");
    } catch (err) {
      setBanner("registerBanner", err.message, "error");
    }
  };

  $("requestResetForm").onsubmit = async (e) => {
    e.preventDefault();
    setBanner("resetBanner", "");
    try {
      const res = await api("/api/auth/request-reset", {
        method: "POST",
        body: JSON.stringify({ email: $("resetIdentifier").value }),
      });
      state.pendingResetIdentifier = res.email;
      $("confirmResetForm").classList.remove("hidden");
      setBanner("resetBanner", res.message, "success");
    } catch (err) {
      setBanner("resetBanner", err.message, "error");
    }
  };

  $("confirmResetForm").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const res = await api("/api/auth/reset-password", {
        method: "POST",
        body: JSON.stringify({
          email: state.pendingResetIdentifier,
          otp: $("resetOtpInput").value,
          new_password: $("resetNewPassword").value,
        }),
      });
      switchAuthTab("login");
      setBanner("loginBanner", res.message, "success");
    } catch (err) {
      setBanner("resetBanner", err.message, "error");
    }
  };

  // Checkout wizard
  $("checkoutStep1").onsubmit = async (e) => {
    e.preventDefault();
    setBanner("checkoutAlert", "");
    try {
      await prepareOrderReview();
      showCheckoutStep(2);
    } catch (err) {
      setBanner("checkoutAlert", err.message, "error");
    }
  };
  $("backToStep1Btn").onclick = () => showCheckoutStep(1);
  $("goToPaymentBtn").onclick = () => showCheckoutStep(3);
  $("backToStep2Btn").onclick = () => showCheckoutStep(2);
  $("payNowBtn").onclick = submitCheckoutPayment;
  $("reconcileOrderBtn").onclick = () => handleReconcile("restore");
  $("refundOrphanBtn").onclick = () => handleReconcile("refund");

  // Invoice & Cancellation
  $("downloadInvoiceBtn").onclick = downloadInvoiceFile;
  $("cancelOrderForm").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const res = await api(`/api/orders/${state.cancelOrderId}/cancel`, {
        method: "POST",
        body: JSON.stringify({ reason: $("cancelReason").value }),
      });
      closeModal("cancelModal");
      showToast(res.message, "success");
      loadProducts();
      loadOrders();
    } catch (err) {
      showToast(err.message, "error");
    }
  };
}

async function init() {
  bindEvents();
  saveCart();
  await refreshSession();
  await loadProducts();
  const health = await api("/api/health").catch(() => null);
  if (health) updateHealthBadge(health.services);
}

init();
