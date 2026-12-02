const adminState = {
  user: null,
  activeDbTable: "users_table",
  cachedDbTables: {},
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

function renderSessionControls() {
  const box = $("adminSessionControls");
  if (!adminState.user) {
    box.innerHTML = `<span class="muted">Not Signed In</span>`;
    return;
  }
  box.innerHTML = `
    <span class="user-pill">
      <span>${esc(adminState.user.name)} (${esc(adminState.user.role)})</span>
      <button class="link-btn" id="adminSignOutBtn">Sign Out</button>
    </span>
  `;
  $("adminSignOutBtn").onclick = async () => {
    await api("/api/auth/logout", { method: "POST" });
    adminState.user = null;
    renderSessionControls();
    await loadAdminOverview();
    showToast("Signed out of Backend Panel.", "info");
  };
}

function renderRowsTable(rows) {
  if (!rows || rows.length === 0) {
    return `<p class="muted" style="padding:10px 0;">No records found.</p>`;
  }
  const cols = Object.keys(rows[0]);
  return `
    <table class="data-table">
      <thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
      <tbody>
        ${rows
          .map(
            (r) =>
              `<tr>${cols
                .map((c) => `<td>${esc(r[c] === null || r[c] === undefined ? "" : r[c])}</td>`)
                .join("")}</tr>`
          )
          .join("")}
      </tbody>
    </table>`;
}

async function loadDatabaseExplorer() {
  const res = await api("/api/admin/db-tables");
  adminState.cachedDbTables = res.tables || {};
  $("dbTableWrap").innerHTML = renderRowsTable(adminState.cachedDbTables[adminState.activeDbTable] || []);
}

async function runSqlInspectorQuery() {
  try {
    const res = await api("/api/admin/db-query", {
      method: "POST",
      body: JSON.stringify({ sql: $("sqlInput").value }),
    });
    $("sqlResultWrap").innerHTML = renderRowsTable(res.rows);
  } catch (err) {
    $("sqlResultWrap").innerHTML = `<div class="alert error">${esc(err.message)}</div>`;
  }
}

function updateHealthBadge(services) {
  const degraded = services.paymentGateway !== "Operational" || services.deliveryService !== "Operational";
  const badge = $("healthBadge");
  badge.classList.toggle("degraded", degraded);
  badge.innerHTML = `<span class="dot"></span> ${degraded ? "Service Alert" : "System Online"}`;
}

async function loadAdminOverview() {
  const isAdmin = adminState.user && adminState.user.role === "admin";
  $("adminAuthGate").classList.toggle("hidden", isAdmin);
  $("adminWorkspace").classList.toggle("hidden", !isAdmin);

  if (!isAdmin) {
    if (adminState.user && adminState.user.role !== "admin") {
      setBanner(
        "adminGateAlert",
        `Signed in as "${adminState.user.email}" (${adminState.user.role}). Customer accounts are blocked from the Backend Panel — sign in with an Administrator account.`,
        "error"
      );
    }
    return;
  }

  setBanner("adminGateAlert", "");
  const data = await api("/api/admin/overview");

  $("adminKpis").innerHTML = `
    <div class="kpi-card"><span class="muted">Total Revenue</span><span class="kpi-val">${money(data.kpis.total_revenue)}</span></div>
    <div class="kpi-card"><span class="muted">Total Orders</span><span class="kpi-val">${data.kpis.total_orders}</span></div>
    <div class="kpi-card"><span class="muted">Active Deliveries</span><span class="kpi-val">${data.kpis.active_deliveries}</span></div>
    <div class="kpi-card"><span class="muted">Low / Out-of-Stock Alerts</span><span class="kpi-val">${data.kpis.low_stock_count}</span></div>
  `;

  $("adminProductsTbody").innerHTML = data.products
    .map(
      (p) => `
    <tr>
      <td><strong>${esc(p.name)}</strong></td>
      <td>${esc(p.category)}<br/><small class="muted">${esc(p.occasion)}</small></td>
      <td><input type="number" id="admPrice_${p.product_id}" value="${p.price}" style="width:90px;" /></td>
      <td><input type="number" id="admStock_${p.product_id}" value="${p.stock}" min="0" style="width:75px;" /></td>
      <td>
        <select id="admStatus_${p.product_id}">
          <option ${p.stock_status === "Available" ? "selected" : ""}>Available</option>
          <option ${p.stock_status === "Low in Stock" ? "selected" : ""}>Low in Stock</option>
          <option ${p.stock_status === "Out of Stock" ? "selected" : ""}>Out of Stock</option>
        </select>
      </td>
      <td>
        <button class="btn btn-outline btn-sm" data-save-prod="${p.product_id}">Save</button>
        <button class="btn btn-danger btn-sm" data-del-prod="${p.product_id}">Delete</button>
      </td>
    </tr>`
    )
    .join("");

  $("adminOrdersTbody").innerHTML = data.order_list
    .map(
      (o) => `
    <tr>
      <td><strong>${esc(o.order_code)}</strong></td>
      <td>${esc(o.recipient_name)}<br/><small class="muted">${esc(o.delivery_date)} • ${esc(o.delivery_slot)}</small></td>
      <td>${money(o.total_amount)}<br/><small class="muted">${esc(o.payment_method)} (${esc(o.payment_status)})</small></td>
      <td>
        <select id="admStaff_${o.order_id}">
          <option ${o.delivery_staff === "Unassigned" ? "selected" : ""}>Unassigned</option>
          <option ${o.delivery_staff === "Ramesh Das" ? "selected" : ""}>Ramesh Das</option>
          <option ${o.delivery_staff === "Suman Ghosh" ? "selected" : ""}>Suman Ghosh</option>
          <option ${o.delivery_staff === "Anita Roy" ? "selected" : ""}>Anita Roy</option>
        </select>
      </td>
      <td>
        <select id="admOrdStatus_${o.order_id}">
          ${["Confirmed", "Prepared", "Dispatched", "Delivered", "Cancelled"]
            .map((s) => `<option ${o.status === s ? "selected" : ""}>${s}</option>`)
            .join("")}
        </select>
      </td>
      <td><button class="btn btn-primary btn-sm" data-save-ord="${o.order_id}">Update</button></td>
    </tr>`
    )
    .join("");

  $("healthMonitorList").innerHTML = Object.entries(data.service_health)
    .map(
      ([k, v]) => `
      <div class="health-row">
        <strong>${esc(k)}</strong>
        <span class="status-tag ${v === "Operational" ? "Available" : "Out"}" style="position:static;">${esc(v)}</span>
      </div>`
    )
    .join("");

  $("backupList").innerHTML = data.backups
    .map((b) => `<li><a class="link-btn" href="/api/admin/backup/${encodeURIComponent(b)}">${esc(b)}</a></li>`)
    .join("");
  $("alertsList").innerHTML =
    data.alerts.length === 0
      ? `<li>No active system alerts.</li>`
      : data.alerts.map((a) => `<li><strong>[${esc(a.severity)}]</strong> ${esc(a.message)}</li>`).join("");
  $("activityLogList").innerHTML = data.logs
    .map((l) => `<li><strong>${esc(l.action)}</strong> (${esc(l.actor)}): ${esc(l.details)}</li>`)
    .join("");

  $("dashboardJsonPre").textContent = JSON.stringify(
    {
      order_list: data.order_list.map((o) => ({
        order_id: o.order_id,
        order_code: o.order_code,
        recipient_name: o.recipient_name,
        delivery_date: o.delivery_date,
        status: o.status,
      })),
      delivery_dates: data.delivery_dates,
      order_statuses: data.order_statuses,
    },
    null,
    2
  );

  await loadDatabaseExplorer();
  updateHealthBadge(data.service_health);
}

function bindEvents() {
  $("adminGateForm").onsubmit = async (e) => {
    e.preventDefault();
    setBanner("adminGateAlert", "");
    try {
      const res = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          email: $("adminGateEmail").value,
          password: $("adminGatePassword").value,
        }),
      });
      if (res.user.role !== "admin") {
        await api("/api/auth/logout", { method: "POST" });
        adminState.user = null;
        renderSessionControls();
        setBanner("adminGateAlert", "Access denied: Only Administrator accounts can access the Backend Panel.", "error");
        return;
      }
      adminState.user = res.user;
      renderSessionControls();
      showToast("Authenticated to Backend Control Panel.", "success");
      await loadAdminOverview();
    } catch (err) {
      setBanner("adminGateAlert", err.message, "error");
    }
  };

  document.querySelectorAll("[data-admin-tab]").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("[data-admin-tab]").forEach((b) => b.classList.toggle("active", b === btn));
      $("adminTabProducts").classList.toggle("hidden", btn.dataset.adminTab !== "products");
      $("adminTabOrders").classList.toggle("hidden", btn.dataset.adminTab !== "orders");
      $("adminTabDatabase").classList.toggle("hidden", btn.dataset.adminTab !== "database");
      $("adminTabSystem").classList.toggle("hidden", btn.dataset.adminTab !== "system");
      if (btn.dataset.adminTab === "database") {
        loadDatabaseExplorer();
        runSqlInspectorQuery();
      }
    };
  });

  $("dbTablePills").onclick = (e) => {
    const btn = e.target.closest("[data-db-table]");
    if (!btn) return;
    adminState.activeDbTable = btn.dataset.dbTable;
    document.querySelectorAll("[data-db-table]").forEach((b) => b.classList.toggle("active", b === btn));
    $("dbTableWrap").innerHTML = renderRowsTable(adminState.cachedDbTables[adminState.activeDbTable] || []);
  };
  $("refreshDbBtn").onclick = () => loadDatabaseExplorer();
  $("sqlQueryForm").onsubmit = (e) => {
    e.preventDefault();
    runSqlInspectorQuery();
  };
  document.querySelectorAll("[data-sql-preset]").forEach((btn) => {
    btn.onclick = () => {
      $("sqlInput").value = btn.dataset.sqlPreset;
      runSqlInspectorQuery();
    };
  });

  $("addProductForm").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api("/api/admin/products", {
        method: "POST",
        body: JSON.stringify({
          name: $("prodName").value,
          category: $("prodCategory").value,
          occasion: $("prodOccasion").value,
          flower_type: $("prodFlower").value,
          colour: $("prodColour").value,
          price: Number($("prodPrice").value),
          stock: Number($("prodStock").value),
          image_url: $("prodImage").value,
          description: $("prodDesc").value,
        }),
      });
      $("addProductForm").reset();
      showToast("Floral product added to catalogue!", "success");
      await loadAdminOverview();
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  $("adminProductsTbody").onclick = async (e) => {
    try {
      const saveBtn = e.target.closest("[data-save-prod]");
      if (saveBtn) {
        const id = Number(saveBtn.dataset.saveProd);
        await api(`/api/admin/products/${id}`, {
          method: "PUT",
          body: JSON.stringify({
            price: Number($(`admPrice_${id}`).value),
            stock: Number($(`admStock_${id}`).value),
            stock_status: $(`admStatus_${id}`).value,
          }),
        });
        showToast("Product inventory updated.", "success");
        await loadAdminOverview();
        return;
      }
      const delBtn = e.target.closest("[data-del-prod]");
      if (delBtn) {
        const id = Number(delBtn.dataset.delProd);
        await api(`/api/admin/products/${id}`, { method: "DELETE" });
        showToast("Product deleted from catalogue.", "info");
        await loadAdminOverview();
      }
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  $("adminOrdersTbody").onclick = async (e) => {
    const btn = e.target.closest("[data-save-ord]");
    if (!btn) return;
    try {
      const id = Number(btn.dataset.saveOrd);
      await api(`/api/admin/orders/${id}/delivery`, {
        method: "PUT",
        body: JSON.stringify({
          delivery_staff: $(`admStaff_${id}`).value,
          status: $(`admOrdStatus_${id}`).value,
        }),
      });
      showToast("Order delivery status & staff updated.", "success");
      await loadAdminOverview();
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  $("toggleGatewayBtn").onclick = async () => {
    try {
      await api("/api/admin/health/simulate", {
        method: "POST",
        body: JSON.stringify({ service: "paymentGateway" }),
      });
      loadAdminOverview();
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  $("toggleDeliveryBtn").onclick = async () => {
    try {
      await api("/api/admin/health/simulate", {
        method: "POST",
        body: JSON.stringify({ service: "deliveryService" }),
      });
      loadAdminOverview();
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  $("runBackupBtn").onclick = async () => {
    try {
      const res = await api("/api/admin/backup", { method: "POST" });
      showToast(res.message, "success");
      loadAdminOverview();
    } catch (err) {
      showToast(err.message, "error");
    }
  };
}

async function init() {
  bindEvents();
  const { user } = await api("/api/auth/me");
  adminState.user = user;
  renderSessionControls();
  await loadAdminOverview();
  const health = await api("/api/health").catch(() => null);
  if (health) updateHealthBadge(health.services);
}

init();
