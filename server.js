const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { loadEnvFile, sendOtpEmail } = require("./mailer");

loadEnvFile(process.env.OFSS_ENV_FILE || path.join(__dirname, ".env"));

const PORT = Number(process.env.PORT || 5000);
const HOST = process.env.HOST || "0.0.0.0";
const BASE_DIR = __dirname;
const DATA_DIR = process.env.OFSS_DATA_DIR || BASE_DIR;
const PUBLIC_DIR = path.join(BASE_DIR, "public");
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const DB_PATH = path.join(DATA_DIR, "ofss.db");
const SESSION_SECRET = process.env.OFSS_SECRET || crypto.randomBytes(32).toString("hex");

fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");

// Simulated service health state for SRS 3.2.6.4 monitoring & alerts
const serviceHealth = {
  website: "Operational",
  database: "Operational",
  paymentGateway: "Operational",
  deliveryService: "Operational",
};

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".csv": "text/csv; charset=utf-8",
};

// ---------------- Password & Session Helpers ----------------

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const [salt, keyHex] = String(storedHash).split(":");
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, "hex");
  return derived.length === keyBuf.length && crypto.timingSafeEqual(derived, keyBuf);
}

function signToken(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== "string") return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expectedSig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  if (sig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.exp || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function signSession(user) {
  return signToken({
    user_id: user.user_id,
    email: user.email,
    role: user.role,
    exp: Date.now() + 1000 * 60 * 60 * 12,
  });
}

function signLoginChallenge(user) {
  return signToken({
    user_id: user.user_id,
    email: user.email,
    purpose: "login_2fa",
    exp: Date.now() + 1000 * 60 * 10,
  });
}

function verifyLoginChallenge(token) {
  const data = verifyToken(token);
  if (!data || data.purpose !== "login_2fa") return null;
  return data;
}

function parseSession(req) {
  const cookieHeader = req.headers.cookie || "";
  const match = cookieHeader
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith("ofss_session="));
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith("Bearer ")
    ? authHeader.slice(7)
    : match
    ? decodeURIComponent(match.slice("ofss_session=".length))
    : null;
  const data = verifyToken(token);
  if (!data || data.purpose) return null;
  return db
    .prepare("SELECT user_id, name, email, mobile, role, is_verified FROM users_table WHERE user_id = ?")
    .get(data.user_id);
}

function maskEmail(email) {
  const [local, domain] = String(email || "").split("@");
  if (!local || !domain) return String(email || "");
  if (local.length <= 2) return `${local[0]}*@${domain}`;
  return `${local[0]}${"*".repeat(Math.min(5, local.length - 2))}${local[local.length - 1]}@${domain}`;
}

async function issueAndSendOtp({ email, name, purpose }) {
  const cleanEmail = String(email).trim().toLowerCase();
  const now = Date.now();
  const lastOtp = db
    .prepare("SELECT id, created_at, consumed FROM otps WHERE identifier = ? AND purpose = ? ORDER BY id DESC LIMIT 1")
    .get(cleanEmail, purpose);

  if (lastOtp && lastOtp.consumed === 0 && lastOtp.created_at && now - lastOtp.created_at < 30 * 1000) {
    const waitSecs = Math.ceil((30 * 1000 - (now - lastOtp.created_at)) / 1000);
    const err = new Error(`Please wait ${waitSecs}s before requesting another OTP.`);
    err.status = 429;
    throw err;
  }

  const otpCode = String(crypto.randomInt(100000, 1000000));
  try {
    await sendOtpEmail({ to: cleanEmail, name, code: otpCode, purpose });
  } catch (mailErr) {
    const err = new Error(mailErr.message || "Failed to send OTP email.");
    err.status = 503;
    throw err;
  }

  db.prepare("UPDATE otps SET consumed = 1 WHERE identifier = ? AND purpose = ? AND consumed = 0").run(
    cleanEmail,
    purpose
  );
  db.prepare(
    "INSERT INTO otps (identifier, purpose, code, expires_at, consumed, attempts, created_at) VALUES (?, ?, ?, ?, 0, 0, ?)"
  ).run(cleanEmail, purpose, otpCode, now + 10 * 60 * 1000, now);
}

function consumeOtpCode({ identifier, purpose, code }) {
  const cleanId = String(identifier || "").trim().toLowerCase();
  const cleanCode = String(code || "").trim();
  const record = db
    .prepare("SELECT * FROM otps WHERE identifier = ? AND purpose = ? AND consumed = 0 ORDER BY id DESC LIMIT 1")
    .get(cleanId, purpose);

  if (!record || record.expires_at < Date.now()) {
    return { ok: false, error: "Invalid or expired OTP code." };
  }

  const matches =
    cleanCode.length === record.code.length &&
    crypto.timingSafeEqual(Buffer.from(cleanCode, "utf8"), Buffer.from(record.code, "utf8"));

  if (!matches) {
    const nextAttempts = (record.attempts || 0) + 1;
    if (nextAttempts >= 5) {
      db.prepare("UPDATE otps SET attempts = ?, consumed = 1 WHERE id = ?").run(nextAttempts, record.id);
      return { ok: false, error: "Too many incorrect OTP attempts. Please request a new OTP." };
    }
    db.prepare("UPDATE otps SET attempts = ? WHERE id = ?").run(nextAttempts, record.id);
    return { ok: false, error: "Invalid or expired OTP code." };
  }

  db.prepare("UPDATE otps SET consumed = 1 WHERE id = ?").run(record.id);
  return { ok: true, record };
}

// ---------------- Database Schema Aligned with Data Dictionary ----------------

function initDatabase() {
  db.exec(`
    -- Data Dictionary: users_table {user_id, name, email, password, role}
    CREATE TABLE IF NOT EXISTS users_table (
      user_id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'customer',
      mobile TEXT NOT NULL UNIQUE,
      is_verified INTEGER NOT NULL DEFAULT 1,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER DEFAULT NULL,
      created_at TEXT NOT NULL
    );

    -- Data Dictionary: products_table {product_id, name, price, category, image_url, stock_status}
    CREATE TABLE IF NOT EXISTS products_table (
      product_id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      price REAL NOT NULL,
      category TEXT NOT NULL,
      image_url TEXT NOT NULL,
      stock_status TEXT NOT NULL DEFAULT 'Available',
      occasion TEXT NOT NULL,
      flower_type TEXT NOT NULL,
      colour TEXT NOT NULL,
      size TEXT NOT NULL,
      delivery_charge REAL NOT NULL DEFAULT 60,
      stock INTEGER NOT NULL DEFAULT 10,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Data Dictionary: orders_table {order_id, user_id, recipient_name, delivery_address, gift_message, delivery_date, status}
    CREATE TABLE IF NOT EXISTS orders_table (
      order_id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      recipient_name TEXT NOT NULL,
      delivery_address TEXT NOT NULL,
      gift_message TEXT DEFAULT '',
      delivery_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Confirmed',
      order_code TEXT NOT NULL UNIQUE,
      recipient_phone TEXT NOT NULL,
      delivery_slot TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      subtotal REAL NOT NULL,
      discount REAL NOT NULL DEFAULT 0,
      coupon_code TEXT DEFAULT '',
      delivery_charge REAL NOT NULL DEFAULT 0,
      gst_amount REAL NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL,
      payment_status TEXT NOT NULL,
      delivery_staff TEXT DEFAULT 'Unassigned',
      refund_amount REAL NOT NULL DEFAULT 0,
      cancel_reason TEXT DEFAULT '',
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users_table(user_id)
    );

    CREATE TABLE IF NOT EXISTS otps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      identifier TEXT NOT NULL,
      purpose TEXT NOT NULL,
      code TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      rating INTEGER NOT NULL,
      comment TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (product_id) REFERENCES products_table(product_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      product_name TEXT NOT NULL,
      unit_price REAL NOT NULL,
      quantity INTEGER NOT NULL,
      line_total REAL NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders_table(order_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tx_ref TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      method TEXT NOT NULL,
      gateway_status TEXT NOT NULL,
      order_code TEXT DEFAULT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_name TEXT NOT NULL,
      severity TEXT NOT NULL,
      message TEXT NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
  `);

  const otpCols = db.prepare("PRAGMA table_info(otps)").all().map((c) => c.name);
  if (!otpCols.includes("attempts")) {
    db.exec("ALTER TABLE otps ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
  }
  if (!otpCols.includes("created_at")) {
    db.exec("ALTER TABLE otps ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
  }

  const userCount = db.prepare("SELECT COUNT(*) AS c FROM users_table").get().c;
  if (userCount === 0) {
    const now = new Date().toISOString();
    const insertUser = db.prepare(
      "INSERT INTO users_table (name, email, password, role, mobile, is_verified, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)"
    );
    insertUser.run("Sagar Sharma", "customer@florashop.com", hashPassword("password123"), "customer", "9830011223", now);
    insertUser.run("Sagar Sharma (Admin)", "sagarsharma.7435@gmail.com", hashPassword("admin123"), "admin", "9830099999", now);
  } else {
    const oldAdmin = db
      .prepare("SELECT user_id FROM users_table WHERE LOWER(email) = 'admin@florashop.com' AND role = 'admin'")
      .get();
    const newAdminExists = db
      .prepare("SELECT user_id FROM users_table WHERE LOWER(email) = 'sagarsharma.7435@gmail.com'")
      .get();
    if (oldAdmin && !newAdminExists) {
      db.prepare("UPDATE users_table SET email = 'sagarsharma.7435@gmail.com' WHERE user_id = ?").run(oldAdmin.user_id);
    }
  }

  const productCount = db.prepare("SELECT COUNT(*) AS c FROM products_table").get().c;
  if (productCount === 0) {
    const now = new Date().toISOString();
    const seedProducts = [
      [
        "Classic Red Rose Bouquet",
        899,
        "Fresh Bouquet",
        "/images/red-rose-bouquet.svg",
        "Available",
        "Anniversary",
        "Roses",
        "Red",
        "12 Long-Stem Roses",
        60,
        18,
        "Hand-tied bouquet of 12 velvety red roses wrapped in breathable botanical kraft paper with eucalyptus accents.",
      ],
      [
        "Orchid Elegance Vase",
        1650,
        "Vase Arrangement",
        "/images/orchid-vase.svg",
        "Available",
        "Mother's Day",
        "Orchids",
        "Purple",
        "8 Stems in Glass Vase",
        80,
        4,
        "Exotic purple dendrobium orchids arranged in a crystal-clear cylinder vase for refined celebrations.",
      ],
      [
        "Sunshine Sunflower Bouquet",
        749,
        "Fresh Bouquet",
        "/images/sunflower-bouquet.svg",
        "Available",
        "Birthday",
        "Sunflowers",
        "Yellow",
        "6 Blooms + Baby's Breath",
        60,
        14,
        "Radiant golden sunflowers paired with delicate white gypsophila to brighten birthdays and warm wishes.",
      ],
      [
        "Pastel Tulip Romance",
        1299,
        "Fresh Bouquet",
        "/images/pastel-tulips.svg",
        "Available",
        "Wedding & Engagement",
        "Tulips",
        "Pink",
        "10 Imported Dutch Tulips",
        70,
        9,
        "Freshly cut blush pink Dutch tulips wrapped in linen ribbon for anniversaries and engagements.",
      ],
      [
        "Royal Lily Ceramic Vase",
        1399,
        "Vase Arrangement",
        "/images/white-lily-vase.svg",
        "Low in Stock",
        "Housewarming",
        "Lilies",
        "White",
        "5 Fragrant Asiatic Lilies",
        80,
        3,
        "Fragrant white Asiatic lilies styled in a matte stoneware ceramic vase, ideal for new homes.",
      ],
      [
        "Blush Carnation & Rose Basket",
        1199,
        "Flower Basket",
        "/images/carnation-basket.svg",
        "Available",
        "Mother's Day",
        "Mixed Seasonal",
        "Pink",
        "18 Mixed Stems in Wicker",
        75,
        12,
        "Handwoven wicker basket filled with soft pink carnations, spray roses, and lush seasonal greens.",
      ],
      [
        "Peace Lily Indoor Plant",
        449,
        "Potted Plant",
        "/images/peace-lily-plant.svg",
        "Available",
        "Housewarming",
        "Lilies",
        "Green",
        "6-Inch Ceramic Planter",
        50,
        22,
        "Air-purifying Spathiphyllum Peace Lily potted in a minimalist ivory ceramic planter with care card.",
      ],
      [
        "Luxury Rose & Chocolate Gift Box",
        2299,
        "Gift Box with Flowers",
        "/images/rose-gift-box.svg",
        "Available",
        "Anniversary",
        "Roses",
        "Red",
        "15 Roses + Truffle Box",
        0,
        7,
        "Signature keepsake floral drawer box featuring crimson roses alongside artisanal dark truffles.",
      ],
    ];

    const insProd = db.prepare(`
      INSERT INTO products_table (
        name, price, category, image_url, stock_status, occasion, flower_type, colour, size, delivery_charge, stock, description, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const p of seedProducts) insProd.run(...p, now);

    const insRev = db.prepare(
      "INSERT INTO reviews (product_id, user_name, rating, comment, created_at) VALUES (?, ?, ?, ?, ?)"
    );
    insRev.run(1, "Ananya Chatterjee", 5, "Fresh velvety roses that stayed vibrant for a full week!", now);
    insRev.run(1, "Rohan Sen", 5, "Evening delivery arrived right on schedule with a neat card.", now);
    insRev.run(2, "Priya Mukherjee", 5, "The purple orchids looked stunning on Mother's Day.", now);
    insRev.run(3, "Devika Bose", 4, "Bright and cheerful sunflowers, great birthday surprise.", now);
    insRev.run(7, "Arjun Das", 5, "Healthy plant and sturdy packaging, zero leaf damage.", now);
  }

  const orderCount = db.prepare("SELECT COUNT(*) AS c FROM orders_table").get().c;
  if (orderCount === 0) {
    const now = new Date().toISOString();
    const orderInfo = db
      .prepare(
        `INSERT INTO orders_table (
          user_id, recipient_name, delivery_address, gift_message, delivery_date, status,
          order_code, recipient_phone, delivery_slot, payment_method,
          subtotal, discount, coupon_code, delivery_charge, gst_amount, total_amount,
          payment_status, delivery_staff, idempotency_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        1,
        "Priya Mukherjee",
        "42 Salt Lake Sector V, Kolkata 700091",
        "Happy Anniversary!",
        "2026-12-05",
        "Confirmed",
        "OFSS-ORD-1001",
        "9874111223",
        "Evening (5 PM - 8 PM)",
        "UPI",
        1798,
        200,
        "SAGAR2026",
        60,
        82.9,
        1740.9,
        "Paid",
        "Unassigned",
        "seed-ord-1001",
        now
      );

    db.prepare(
      "INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, line_total) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(orderInfo.lastInsertRowid, 1, "Classic Red Rose Bouquet", 899, 2, 1798);

    logActivity("System", "SEED_DATA", "Initialized OFSS database (users_table, products_table, orders_table)");
  }
}

function logActivity(actor, action, details) {
  db.prepare("INSERT INTO activity_logs (actor, action, details, created_at) VALUES (?, ?, ?, ?)").run(
    actor,
    action,
    details,
    new Date().toISOString()
  );
}

function computeStockStatus(stock, forcedStatus) {
  if (stock <= 0) return "Out of Stock";
  if (forcedStatus === "Out of Stock") return "Out of Stock";
  if (stock <= 3 || forcedStatus === "Low in Stock") return "Low in Stock";
  return "Available";
}

function calculatePricing(cartItems, couponCode = "", deliverySlot = "") {
  if (!Array.isArray(cartItems) || cartItems.length === 0) {
    throw new Error("Shopping cart is empty.");
  }

  let subtotal = 0;
  let baseDelivery = 0;
  const resolvedItems = [];

  for (const item of cartItems) {
    const product = db.prepare("SELECT * FROM products_table WHERE product_id = ?").get(Number(item.product_id));
    if (!product) throw new Error(`Product ID ${item.product_id} not found.`);
    const qty = Number(item.quantity);
    if (!Number.isInteger(qty) || qty <= 0) throw new Error(`Invalid quantity for ${product.name}.`);
    if (product.stock_status === "Out of Stock" || product.stock <= 0) {
      throw new Error(`${product.name} is currently Out of Stock.`);
    }
    if (qty > product.stock) {
      throw new Error(`Insufficient stock for ${product.name}. Only ${product.stock} left.`);
    }
    const lineTotal = round2(product.price * qty);
    subtotal = round2(subtotal + lineTotal);
    baseDelivery = Math.max(baseDelivery, product.delivery_charge);
    resolvedItems.push({ product, quantity: qty, line_total: lineTotal });
  }

  const code = String(couponCode || "").trim().toUpperCase();
  let discount = 0;
  if (code === "SAGAR2026") {
    discount = Math.min(200, subtotal);
  } else if (code === "BLOOM10") {
    discount = round2(subtotal * 0.1);
  } else if (code) {
    throw new Error("Invalid coupon code. Try SAGAR2026 or BLOOM10.");
  }

  let deliveryCharge = subtotal >= 1999 ? 0 : baseDelivery;
  if (String(deliverySlot).includes("Midnight")) {
    deliveryCharge = round2(deliveryCharge + 100);
  }

  const taxableAmount = Math.max(0, round2(subtotal - discount + deliveryCharge));
  const gstAmount = round2(taxableAmount * 0.05); // 5% GST (2.5% CGST + 2.5% SGST)
  const totalAmount = round2(taxableAmount + gstAmount);

  return {
    resolvedItems,
    subtotal,
    discount,
    couponCode: code,
    deliveryCharge,
    gstAmount,
    totalAmount,
  };
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function createBackupSnapshot(trigger = "manual") {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `ofss-backup-${stamp}.json`;
  const snapshot = {
    created_at: new Date().toISOString(),
    trigger,
    users_table: db.prepare("SELECT user_id, name, email, mobile, role, is_verified, created_at FROM users_table").all(),
    products_table: db.prepare("SELECT * FROM products_table").all(),
    orders_table: db.prepare("SELECT * FROM orders_table").all(),
    order_items: db.prepare("SELECT * FROM order_items").all(),
    payments: db.prepare("SELECT * FROM payments").all(),
    reviews: db.prepare("SELECT * FROM reviews").all(),
  };
  fs.writeFileSync(path.join(BACKUP_DIR, filename), JSON.stringify(snapshot, null, 2), "utf8");
  logActivity("System", "BACKUP_CREATED", `Saved ${trigger} backup snapshot: ${filename}`);
  return filename;
}

function createOrderRecord(user, pricing, checkoutPayload, txRef, idempotencyKey) {
  const nextSeq = db.prepare("SELECT IFNULL(MAX(order_id), 1000) + 1001 AS n FROM orders_table").get().n;
  const orderCode = `OFSS-ORD-${nextSeq}`;
  const now = new Date().toISOString();
  const payMethod = checkoutPayload.payment_method || "UPI";
  const paymentStatus = payMethod === "Cash on Delivery" ? "COD Pending" : "Paid";
  const giftMessage = checkoutPayload.gift_message ?? checkoutPayload.personal_message ?? "";

  const res = db
    .prepare(
      `INSERT INTO orders_table (
        user_id, recipient_name, delivery_address, gift_message, delivery_date, status,
        order_code, recipient_phone, delivery_slot, payment_method,
        subtotal, discount, coupon_code, delivery_charge, gst_amount, total_amount,
        payment_status, delivery_staff, idempotency_key, created_at
      ) VALUES (?, ?, ?, ?, ?, 'Confirmed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Unassigned', ?, ?)`
    )
    .run(
      user.user_id,
      checkoutPayload.recipient_name,
      checkoutPayload.delivery_address,
      giftMessage,
      checkoutPayload.delivery_date,
      orderCode,
      checkoutPayload.recipient_phone || "9830011223",
      checkoutPayload.delivery_slot || "Evening (5 PM - 8 PM)",
      payMethod,
      pricing.subtotal,
      pricing.discount,
      pricing.couponCode,
      pricing.deliveryCharge,
      pricing.gstAmount,
      pricing.totalAmount,
      paymentStatus,
      idempotencyKey,
      now
    );

  const insertItem = db.prepare(
    "INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, line_total) VALUES (?, ?, ?, ?, ?, ?)"
  );
  const decStock = db.prepare("UPDATE products_table SET stock = ?, stock_status = ? WHERE product_id = ?");

  for (const item of pricing.resolvedItems) {
    insertItem.run(
      res.lastInsertRowid,
      item.product.product_id,
      item.product.name,
      item.product.price,
      item.quantity,
      item.line_total
    );
    const newStock = Math.max(0, item.product.stock - item.quantity);
    const newStatus = computeStockStatus(newStock);
    decStock.run(newStock, newStatus, item.product.product_id);
    if (newStatus === "Low in Stock" || newStatus === "Out of Stock") {
      db.prepare(
        "INSERT INTO system_alerts (service_name, severity, message, created_at) VALUES (?, ?, ?, ?)"
      ).run("Inventory", "Warning", `${item.product.name} is now ${newStatus} (${newStock} units left).`, now);
    }
  }

  db.prepare("UPDATE payments SET order_code = ?, gateway_status = 'COMPLETED' WHERE tx_ref = ?").run(
    orderCode,
    txRef
  );

  logActivity(
    user.name,
    "ORDER_PLACED",
    `Order ${orderCode} (${payMethod}) total Rs ${pricing.totalAmount}. Email/SMS confirmation queued.`
  );

  return db.prepare("SELECT * FROM orders_table WHERE order_id = ?").get(res.lastInsertRowid);
}

// ---------------- HTTP Utilities ----------------

function sendJson(res, statusCode, data, extraHeaders = {}) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function serveStaticFile(reqPath, res) {
  let cleanPath = reqPath;
  if (cleanPath === "/") cleanPath = "/index.html";
  else if (["/admin", "/admin/", "/backend", "/backend/"].includes(cleanPath)) cleanPath = "/admin.html";

  const resolved = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(resolved, (err, buf) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not Found");
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(buf);
  });
}

function hydrateOrders(orders) {
  const getItems = db.prepare("SELECT * FROM order_items WHERE order_id = ?");
  return orders.map((o) => ({ ...o, items: getItems.all(o.order_id) }));
}

function buildAdminDashboardPayload() {
  const products = db.prepare("SELECT * FROM products_table ORDER BY product_id DESC").all();
  const orders = hydrateOrders(db.prepare("SELECT * FROM orders_table ORDER BY order_id DESC").all());
  const logs = db.prepare("SELECT * FROM activity_logs ORDER BY id DESC LIMIT 30").all();
  const alerts = db.prepare("SELECT * FROM system_alerts ORDER BY id DESC LIMIT 15").all();
  const backups = fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()
    .slice(0, 10);

  const revenue = orders
    .filter((o) => o.status !== "Cancelled")
    .reduce((acc, o) => acc + o.total_amount, 0);
  const activeDeliveries = orders.filter(
    (o) => !["Delivered", "Cancelled"].includes(o.status)
  ).length;
  const lowStockCount = products.filter((p) => p.stock_status !== "Available").length;

  // Data Dictionary: admin_dashboard_data {order_list, delivery_dates, order_statuses}
  return {
    order_list: orders,
    delivery_dates: orders.map((o) => ({ order_id: o.order_id, order_code: o.order_code, delivery_date: o.delivery_date })),
    order_statuses: orders.map((o) => ({ order_id: o.order_id, order_code: o.order_code, status: o.status })),
    kpis: {
      total_revenue: round2(revenue),
      total_orders: orders.length,
      active_deliveries: activeDeliveries,
      low_stock_count: lowStockCount,
    },
    products,
    logs,
    alerts,
    backups,
    service_health: serviceHealth,
  };
}

// ---------------- Route Handler ----------------

async function handleApi(req, res, url) {
  const method = req.method;
  const pathname = url.pathname;
  const user = parseSession(req);

  try {
    if (method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        status:
          serviceHealth.paymentGateway === "Operational" && serviceHealth.deliveryService === "Operational"
            ? "healthy"
            : "degraded",
        services: serviceHealth,
      });
    }

    // ---- Auth Endpoints (SRS 3.2.1 & Data Dictionary login_payload / users_table) ----
    if (method === "POST" && pathname === "/api/auth/register") {
      const { name, email, mobile, password } = await readJsonBody(req);
      const cleanName = String(name || "").trim();
      const cleanEmail = String(email || "").trim().toLowerCase();
      const cleanMobile = String(mobile || "").replace(/\s+/g, "");
      if (
        !cleanName ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) ||
        !cleanMobile ||
        !password ||
        String(password).length < 6
      ) {
        return sendJson(res, 400, { error: "Provide valid name, email, mobile number, and 6+ char password." });
      }

      const existingByEmail = db
        .prepare("SELECT user_id, is_verified FROM users_table WHERE LOWER(email) = ?")
        .get(cleanEmail);
      const existingByMobile = db
        .prepare("SELECT user_id, is_verified FROM users_table WHERE mobile = ?")
        .get(cleanMobile);

      if (
        (existingByEmail && existingByEmail.is_verified === 1) ||
        (existingByMobile && (!existingByEmail || existingByMobile.user_id !== existingByEmail.user_id))
      ) {
        return sendJson(res, 409, { error: "An account with this email or mobile number already exists." });
      }

      await issueAndSendOtp({ email: cleanEmail, name: cleanName, purpose: "register" });

      const now = new Date().toISOString();
      if (existingByEmail) {
        db.prepare(
          "UPDATE users_table SET name = ?, mobile = ?, password = ?, created_at = ? WHERE user_id = ?"
        ).run(cleanName, cleanMobile, hashPassword(password), now, existingByEmail.user_id);
      } else {
        db.prepare(
          "INSERT INTO users_table (name, email, password, role, mobile, is_verified, created_at) VALUES (?, ?, ?, 'customer', ?, 0, ?)"
        ).run(cleanName, cleanEmail, hashPassword(password), cleanMobile, now);
      }

      logActivity(cleanName, "REGISTER_OTP_SENT", `Sent registration OTP to ${cleanEmail}`);
      return sendJson(res, 201, {
        message: `Verification OTP sent to your email (${cleanEmail}). Please check your inbox.`,
        email: cleanEmail,
        masked_email: maskEmail(cleanEmail),
      });
    }

    if (method === "POST" && pathname === "/api/auth/verify-otp") {
      const body = await readJsonBody(req);
      const id = String(body.email || body.identifier || "").trim().toLowerCase();
      const otpCheck = consumeOtpCode({ identifier: id, purpose: "register", code: body.otp });
      if (!otpCheck.ok) {
        return sendJson(res, 400, { error: otpCheck.error });
      }

      db.prepare("UPDATE users_table SET is_verified = 1 WHERE LOWER(email) = ?").run(id);
      const verifiedUser = db
        .prepare("SELECT user_id, name, email, mobile, role, is_verified FROM users_table WHERE LOWER(email) = ?")
        .get(id);
      if (!verifiedUser) {
        return sendJson(res, 404, { error: "Account not found." });
      }

      const token = signSession(verifiedUser);
      logActivity(verifiedUser.name, "ACCOUNT_VERIFIED", `Verified account via email OTP (${verifiedUser.email})`);
      return sendJson(
        res,
        200,
        { user: verifiedUser, message: `Account created and logged in as ${verifiedUser.name}.` },
        { "Set-Cookie": `ofss_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax` }
      );
    }

    // Data Dictionary: login_payload {email, password}
    if (method === "POST" && pathname === "/api/auth/login") {
      const body = await readJsonBody(req);
      const rawLogin = String(body.email || body.identifier || "").trim();
      const lowerEmail = rawLogin.toLowerCase();
      const mobileId = rawLogin.replace(/\s+/g, "");

      const account = db
        .prepare("SELECT * FROM users_table WHERE LOWER(email) = ? OR mobile = ?")
        .get(lowerEmail, mobileId);

      if (!account) {
        return sendJson(res, 401, { error: "Invalid email/mobile or password." });
      }

      if (account.locked_until && account.locked_until > Date.now()) {
        const secs = Math.ceil((account.locked_until - Date.now()) / 1000);
        return sendJson(res, 429, {
          locked: true,
          error: `Account temporarily blocked after 3 failed attempts. Try again in ${secs}s or reset password via OTP.`,
        });
      }

      if (!verifyPassword(String(body.password || ""), account.password)) {
        const nextFails = (account.failed_attempts || 0) + 1;
        if (nextFails >= 3) {
          const lockUntil = Date.now() + 60 * 1000;
          db.prepare("UPDATE users_table SET failed_attempts = ?, locked_until = ? WHERE user_id = ?").run(
            nextFails,
            lockUntil,
            account.user_id
          );
          logActivity(account.email, "ACCOUNT_LOCKED", "Temporarily blocked after 3 consecutive failed logins");
          return sendJson(res, 429, {
            locked: true,
            error: "Login temporarily blocked after 3 consecutive incorrect password entries. Please reset your password via OTP.",
          });
        }
        db.prepare("UPDATE users_table SET failed_attempts = ? WHERE user_id = ?").run(nextFails, account.user_id);
        return sendJson(res, 401, {
          error: `Invalid credentials. Attempt ${nextFails} of 3 before temporary block.`,
        });
      }

      if (!account.is_verified) {
        return sendJson(res, 403, {
          unverified: true,
          email: account.email,
          error: "Account not verified. Please complete email OTP verification.",
        });
      }

      db.prepare("UPDATE users_table SET failed_attempts = 0, locked_until = NULL WHERE user_id = ?").run(account.user_id);
      const safeUser = {
        user_id: account.user_id,
        name: account.name,
        email: account.email,
        mobile: account.mobile,
        role: account.role,
      };

      // Keep admin backend login workflow untouched
      if (account.role === "admin") {
        const token = signSession(safeUser);
        logActivity(safeUser.name, "USER_LOGIN", `Logged in as ${safeUser.role} (${safeUser.email})`);
        return sendJson(
          res,
          200,
          { user: safeUser, message: `Welcome back, ${safeUser.name}!` },
          { "Set-Cookie": `ofss_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax` }
        );
      }

      await issueAndSendOtp({ email: account.email, name: account.name, purpose: "login" });
      const loginToken = signLoginChallenge(account);
      const masked = maskEmail(account.email);
      logActivity(account.name, "LOGIN_OTP_SENT", `Sent 2-step sign-in OTP to ${account.email}`);
      return sendJson(res, 200, {
        requires_otp: true,
        login_token: loginToken,
        masked_email: masked,
        message: `A 6-digit verification OTP has been sent to your registered email (${masked}).`,
      });
    }

    if (method === "POST" && pathname === "/api/auth/verify-login-otp") {
      const body = await readJsonBody(req);
      const challenge = verifyLoginChallenge(body.login_token);
      if (!challenge) {
        return sendJson(res, 401, {
          expired: true,
          error: "Sign-in verification session expired. Please enter your credentials again.",
        });
      }

      const account = db
        .prepare("SELECT user_id, name, email, mobile, role, is_verified FROM users_table WHERE user_id = ? AND is_verified = 1")
        .get(challenge.user_id);
      if (!account) {
        return sendJson(res, 401, { error: "Registered account not found or not verified." });
      }

      const otpCheck = consumeOtpCode({ identifier: account.email, purpose: "login", code: body.otp });
      if (!otpCheck.ok) {
        return sendJson(res, 400, { error: otpCheck.error });
      }

      const safeUser = {
        user_id: account.user_id,
        name: account.name,
        email: account.email,
        mobile: account.mobile,
        role: account.role,
      };
      const token = signSession(safeUser);
      logActivity(safeUser.name, "USER_LOGIN", `Logged in as ${safeUser.role} (${safeUser.email}) via email OTP`);
      return sendJson(
        res,
        200,
        { user: safeUser, message: `Welcome back, ${safeUser.name}!` },
        { "Set-Cookie": `ofss_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax` }
      );
    }

    if (method === "POST" && pathname === "/api/auth/resend-otp") {
      const body = await readJsonBody(req);
      const purpose = String(body.purpose || "").trim();

      if (purpose === "login") {
        const challenge = verifyLoginChallenge(body.login_token);
        if (!challenge) {
          return sendJson(res, 401, {
            expired: true,
            error: "Sign-in verification session expired. Please enter your credentials again.",
          });
        }
        const account = db
          .prepare("SELECT user_id, name, email, is_verified FROM users_table WHERE user_id = ? AND is_verified = 1")
          .get(challenge.user_id);
        if (!account) {
          return sendJson(res, 401, { error: "Registered account not found." });
        }
        await issueAndSendOtp({ email: account.email, name: account.name, purpose: "login" });
        const masked = maskEmail(account.email);
        logActivity(account.name, "LOGIN_OTP_RESENT", `Resent 2-step sign-in OTP to ${account.email}`);
        return sendJson(res, 200, {
          masked_email: masked,
          message: `A new 6-digit OTP has been sent to your registered email (${masked}).`,
        });
      }

      if (purpose === "register") {
        const cleanEmail = String(body.email || body.identifier || "").trim().toLowerCase();
        const account = db
          .prepare("SELECT user_id, name, email, is_verified FROM users_table WHERE LOWER(email) = ?")
          .get(cleanEmail);
        if (!account || account.is_verified === 1) {
          return sendJson(res, 400, { error: "No pending unverified registration found for this email." });
        }
        await issueAndSendOtp({ email: account.email, name: account.name, purpose: "register" });
        logActivity(account.name, "REGISTER_OTP_RESENT", `Resent registration OTP to ${account.email}`);
        return sendJson(res, 200, {
          email: account.email,
          message: `A new verification OTP has been sent to your email (${account.email}).`,
        });
      }

      return sendJson(res, 400, { error: "Invalid OTP resend request." });
    }

    if (method === "POST" && pathname === "/api/auth/request-reset") {
      const body = await readJsonBody(req);
      const clean = String(body.email || body.identifier || "").trim().toLowerCase();
      const account = db
        .prepare("SELECT * FROM users_table WHERE (LOWER(email) = ? OR mobile = ?) AND is_verified = 1")
        .get(clean, clean.replace(/\s+/g, ""));
      if (!account) {
        return sendJson(res, 404, { error: "No registered account matches that email or mobile number." });
      }
      await issueAndSendOtp({ email: account.email, name: account.name, purpose: "reset" });
      logActivity(account.email, "PASSWORD_RESET_OTP", `Sent password reset OTP to ${account.email}`);
      return sendJson(res, 200, {
        message: `Reset OTP sent to your registered email (${maskEmail(account.email)}).`,
        email: account.email,
      });
    }

    if (method === "POST" && pathname === "/api/auth/reset-password") {
      const body = await readJsonBody(req);
      const newPassword = body.new_password || body.password;
      if (!newPassword || String(newPassword).length < 6) {
        return sendJson(res, 400, { error: "New password must be at least 6 characters." });
      }
      const id = String(body.email || body.identifier || "").trim().toLowerCase();
      const account = db
        .prepare("SELECT * FROM users_table WHERE (LOWER(email) = ? OR mobile = ?) AND is_verified = 1")
        .get(id, id.replace(/\s+/g, ""));
      if (!account) {
        return sendJson(res, 400, { error: "Invalid or expired reset OTP." });
      }
      const otpCheck = consumeOtpCode({ identifier: account.email, purpose: "reset", code: body.otp });
      if (!otpCheck.ok) {
        return sendJson(res, 400, { error: otpCheck.error === "Invalid or expired OTP code." ? "Invalid or expired reset OTP." : otpCheck.error });
      }
      db.prepare(
        "UPDATE users_table SET password = ?, failed_attempts = 0, locked_until = NULL WHERE user_id = ?"
      ).run(hashPassword(newPassword), account.user_id);
      logActivity(account.email, "PASSWORD_RESET", "Password updated via email OTP and lockout cleared");
      return sendJson(res, 200, { message: "Password updated successfully. You may now sign in." });
    }

    if (method === "GET" && pathname === "/api/auth/me") {
      return sendJson(res, 200, { user: user || null });
    }

    if (method === "POST" && pathname === "/api/auth/logout") {
      if (user) logActivity(user.name, "USER_LOGOUT", `${user.email} signed out`);
      return sendJson(
        res,
        200,
        { ok: true },
        { "Set-Cookie": "ofss_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax" }
      );
    }

    // ---- Product Catalogue & Reviews (products_table) ----
    if (method === "GET" && pathname === "/api/products") {
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const category = url.searchParams.get("category") || "All";
      const occasion = url.searchParams.get("occasion") || "All";
      const flowerType = url.searchParams.get("flower_type") || "All";
      const colour = url.searchParams.get("colour") || "All";
      const maxPrice = Number(url.searchParams.get("max_price") || 0);

      let products = db.prepare(`
        SELECT p.*,
          IFNULL((SELECT ROUND(AVG(rating), 1) FROM reviews r WHERE r.product_id = p.product_id), 4.8) AS avg_rating,
          (SELECT COUNT(*) FROM reviews r WHERE r.product_id = p.product_id) AS review_count
        FROM products_table p
        ORDER BY p.product_id ASC
      `).all();

      if (q) {
        products = products.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.description.toLowerCase().includes(q) ||
            p.flower_type.toLowerCase().includes(q) ||
            p.occasion.toLowerCase().includes(q)
        );
      }
      if (category !== "All") products = products.filter((p) => p.category === category);
      if (occasion !== "All") products = products.filter((p) => p.occasion === occasion);
      if (flowerType !== "All") products = products.filter((p) => p.flower_type === flowerType);
      if (colour !== "All") products = products.filter((p) => p.colour === colour);
      if (maxPrice > 0) products = products.filter((p) => p.price <= maxPrice);

      return sendJson(res, 200, { products });
    }

    const productDetailMatch = pathname.match(/^\/api\/products\/(\d+)$/);
    if (method === "GET" && productDetailMatch) {
      const id = Number(productDetailMatch[1]);
      const product = db.prepare("SELECT * FROM products_table WHERE product_id = ?").get(id);
      if (!product) return sendJson(res, 404, { error: "Product not found" });
      const reviews = db
        .prepare("SELECT * FROM reviews WHERE product_id = ? ORDER BY id DESC")
        .all(id);
      return sendJson(res, 200, { product, reviews });
    }

    const reviewMatch = pathname.match(/^\/api\/products\/(\d+)\/reviews$/);
    if (method === "POST" && reviewMatch) {
      if (!user) return sendJson(res, 401, { error: "Please sign in to submit a review." });
      const productId = Number(reviewMatch[1]);
      const { rating, comment } = await readJsonBody(req);
      const r = Number(rating);
      if (!Number.isInteger(r) || r < 1 || r > 5 || !String(comment || "").trim()) {
        return sendJson(res, 400, { error: "Provide a rating (1-5) and feedback comment." });
      }
      db.prepare(
        "INSERT INTO reviews (product_id, user_name, rating, comment, created_at) VALUES (?, ?, ?, ?, ?)"
      ).run(productId, user.name, r, String(comment).trim(), new Date().toISOString());
      logActivity(user.name, "REVIEW_SUBMITTED", `Rated product #${productId} (${r} stars)`);
      const reviews = db
        .prepare("SELECT * FROM reviews WHERE product_id = ? ORDER BY id DESC")
        .all(productId);
      return sendJson(res, 201, { reviews });
    }

    // ---- Cart Pricing, Checkout & Error Recovery (checkout_payload, orders_table) ----
    if (method === "POST" && pathname === "/api/orders/preview") {
      const body = await readJsonBody(req);
      const cartItems = body.cart_items || body.items;
      const pricing = calculatePricing(cartItems, body.coupon_code, body.delivery_slot);
      return sendJson(res, 200, {
        subtotal: pricing.subtotal,
        discount: pricing.discount,
        coupon_code: pricing.couponCode,
        delivery_charge: pricing.deliveryCharge,
        gst_amount: pricing.gstAmount,
        total_amount: pricing.totalAmount,
      });
    }

    // Data Dictionary: checkout_payload {cart_items, recipient_name, delivery_address, delivery_date, gift_message}
    if (method === "POST" && pathname === "/api/payments/checkout") {
      if (!user) return sendJson(res, 401, { error: "Please sign in before placing an order." });
      const body = await readJsonBody(req);
      const cartItems = body.cart_items || body.items;
      const {
        recipient_name,
        recipient_phone,
        delivery_address,
        delivery_date,
        delivery_slot = "Evening (5 PM - 8 PM)",
        payment_method = "UPI",
        coupon_code,
        idempotency_key,
        simulate_outcome = "success",
      } = body;

      if (!recipient_name || !delivery_address || !delivery_date) {
        return sendJson(res, 400, { error: "Please complete recipient name, delivery address, and delivery date." });
      }
      if (!idempotency_key) {
        return sendJson(res, 400, { error: "Missing checkout idempotency key." });
      }

      const existingOrder = db
        .prepare("SELECT * FROM orders_table WHERE idempotency_key = ?")
        .get(idempotency_key);
      if (existingOrder) {
        return sendJson(res, 200, {
          deduplicated: true,
          message: `Duplicate request prevented. Existing order ${existingOrder.order_code} returned.`,
          order: hydrateOrders([existingOrder])[0],
        });
      }

      const existingPayment = db
        .prepare("SELECT * FROM payments WHERE idempotency_key = ?")
        .get(idempotency_key);
      if (existingPayment && existingPayment.gateway_status === "CAPTURED_PENDING_ORDER") {
        return sendJson(res, 409, {
          needs_reconcile: true,
          tx_ref: existingPayment.tx_ref,
          error: "Payment was already captured by gateway while order creation paused. Click Reconcile & Restore Order.",
        });
      }

      if (serviceHealth.paymentGateway !== "Operational" && payment_method !== "Cash on Delivery") {
        return sendJson(res, 503, { error: "Payment gateway is currently degraded. Try again or choose COD." });
      }

      const pricing = calculatePricing(cartItems, coupon_code, delivery_slot);
      const txRef = `TXN-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const now = new Date().toISOString();

      if (simulate_outcome === "fail") {
        db.prepare(
          "INSERT INTO payments (tx_ref, idempotency_key, user_id, amount, method, gateway_status, payload_json, created_at) VALUES (?, ?, ?, ?, ?, 'FAILED', ?, ?)"
        ).run(txRef, `fail-${Date.now()}-${txRef}`, user.user_id, pricing.totalAmount, payment_method, JSON.stringify(body), now);
        logActivity(user.name, "PAYMENT_FAILED", `Payment ${txRef} declined (${payment_method}). Order not marked paid.`);
        return sendJson(res, 402, {
          error: "Payment authorization failed (Card/UPI declined). Order was not placed or marked as paid.",
          tx_ref: txRef,
        });
      }

      if (simulate_outcome === "network_drop") {
        db.prepare(
          "INSERT INTO payments (tx_ref, idempotency_key, user_id, amount, method, gateway_status, payload_json, created_at) VALUES (?, ?, ?, ?, ?, 'CAPTURED_PENDING_ORDER', ?, ?)"
        ).run(txRef, idempotency_key, user.user_id, pricing.totalAmount, payment_method, JSON.stringify(body), now);
        logActivity(
          user.name,
          "PAYMENT_RECONCILE_PENDING",
          `Gateway captured Rs ${pricing.totalAmount} (${txRef}), but order creation timed out.`
        );
        return sendJson(res, 502, {
          needs_reconcile: true,
          tx_ref: txRef,
          amount: pricing.totalAmount,
          error: "Network drop detected after payment success! Your payment is safe—verify with gateway to restore order or request refund.",
        });
      }

      db.prepare(
        "INSERT INTO payments (tx_ref, idempotency_key, user_id, amount, method, gateway_status, payload_json, created_at) VALUES (?, ?, ?, ?, ?, 'CAPTURED', ?, ?)"
      ).run(txRef, idempotency_key, user.user_id, pricing.totalAmount, payment_method, JSON.stringify(body), now);

      const order = createOrderRecord(user, pricing, body, txRef, idempotency_key);
      return sendJson(res, 201, {
        message: `Payment successful! Order ${order.order_code} confirmed. Confirmation Email & SMS sent.`,
        tx_ref: txRef,
        order: hydrateOrders([order])[0],
      });
    }

    if (method === "POST" && pathname === "/api/payments/reconcile") {
      if (!user) return sendJson(res, 401, { error: "Sign in required." });
      const { tx_ref, action = "restore" } = await readJsonBody(req);
      const pay = db.prepare("SELECT * FROM payments WHERE tx_ref = ? AND user_id = ?").get(tx_ref, user.user_id);
      if (!pay) return sendJson(res, 404, { error: "Transaction reference not found." });

      if (pay.order_code) {
        const ord = db.prepare("SELECT * FROM orders_table WHERE order_code = ?").get(pay.order_code);
        return sendJson(res, 200, {
          message: `Order ${pay.order_code} was already restored.`,
          order: hydrateOrders([ord])[0],
        });
      }

      if (action === "refund") {
        db.prepare("UPDATE payments SET gateway_status = 'REFUNDED' WHERE id = ?").run(pay.id);
        logActivity(user.name, "PAYMENT_REFUNDED", `Refund initiated for orphaned payment ${tx_ref} (Rs ${pay.amount})`);
        return sendJson(res, 200, {
          refunded: true,
          message: `Verified payment ${tx_ref} with gateway. Full refund of Rs ${pay.amount} initiated.`,
        });
      }

      const payload = JSON.parse(pay.payload_json);
      const cartItems = payload.cart_items || payload.items;
      const pricing = calculatePricing(cartItems, payload.coupon_code, payload.delivery_slot);
      const order = createOrderRecord(user, pricing, payload, pay.tx_ref, pay.idempotency_key);
      logActivity(user.name, "ORDER_RECONCILED", `Verified ${tx_ref} with gateway and restored ${order.order_code}`);
      return sendJson(res, 200, {
        message: `Gateway verified payment ${tx_ref}. Order ${order.order_code} restored cleanly!`,
        order: hydrateOrders([order])[0],
      });
    }

    // ---- Orders (List & Cancel/Refund) ----
    if (method === "GET" && pathname === "/api/orders") {
      if (!user) return sendJson(res, 401, { error: "Sign in to view orders." });
      const orders =
        user.role === "admin"
          ? db.prepare("SELECT * FROM orders_table ORDER BY order_id DESC").all()
          : db.prepare("SELECT * FROM orders_table WHERE user_id = ? ORDER BY order_id DESC").all(user.user_id);
      return sendJson(res, 200, { orders: hydrateOrders(orders) });
    }

    const cancelMatch = pathname.match(/^\/api\/orders\/(\d+)\/cancel$/);
    if (method === "POST" && cancelMatch) {
      if (!user) return sendJson(res, 401, { error: "Sign in required." });
      const orderId = Number(cancelMatch[1]);
      const { reason } = await readJsonBody(req);
      const order = db.prepare("SELECT * FROM orders_table WHERE order_id = ?").get(orderId);
      if (!order) return sendJson(res, 404, { error: "Order not found." });
      if (user.role !== "admin" && order.user_id !== user.user_id) {
        return sendJson(res, 403, { error: "Unauthorized" });
      }
      if (order.status === "Cancelled" || order.status === "Delivered") {
        return sendJson(res, 400, { error: `Cannot cancel order in ${order.status} state.` });
      }

      const refund = order.payment_status === "Paid" ? order.total_amount : 0;
      db.prepare(
        "UPDATE orders_table SET status = 'Cancelled', payment_status = ?, refund_amount = ?, cancel_reason = ? WHERE order_id = ?"
      ).run(refund > 0 ? "Refunded" : "Cancelled", refund, String(reason || "Customer requested"), orderId);

      const items = db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(orderId);
      for (const item of items) {
        const p = db.prepare("SELECT * FROM products_table WHERE product_id = ?").get(item.product_id);
        if (p) {
          const restored = p.stock + item.quantity;
          db.prepare("UPDATE products_table SET stock = ?, stock_status = ? WHERE product_id = ?").run(
            restored,
            computeStockStatus(restored),
            p.product_id
          );
        }
      }

      logActivity(
        user.name,
        "ORDER_CANCELLED",
        `Cancelled ${order.order_code}. Stock restored. Refund: Rs ${refund}`
      );
      const updated = db.prepare("SELECT * FROM orders_table WHERE order_id = ?").get(orderId);
      return sendJson(res, 200, {
        message: `Order ${order.order_code} cancelled, stock restored, refund Rs ${refund}.`,
        order: hydrateOrders([updated])[0],
      });
    }

    // ---- Admin Services (admin_dashboard_data, products_table, orders_table) ----
    if (pathname.startsWith("/api/admin/")) {
      if (!user || user.role !== "admin") {
        return sendJson(res, 403, { error: "Administrator access required." });
      }

      if (method === "GET" && (pathname === "/api/admin/overview" || pathname === "/api/admin/dashboard")) {
        return sendJson(res, 200, buildAdminDashboardPayload());
      }

      if (method === "POST" && pathname === "/api/admin/products") {
        const b = await readJsonBody(req);
        if (!b.name || !b.category || Number(b.price) <= 0) {
          return sendJson(res, 400, { error: "Name, category, and positive price are required." });
        }
        const stock = Math.max(0, Number(b.stock || 0));
        const stockStatus = computeStockStatus(stock, b.stock_status || b.status);
        const resIns = db
          .prepare(
            `INSERT INTO products_table (
              name, price, category, image_url, stock_status, occasion, flower_type, colour, size, delivery_charge, stock, description, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            String(b.name).trim(),
            Number(b.price),
            b.category,
            b.image_url || "/images/red-rose-bouquet.svg",
            stockStatus,
            b.occasion || "Birthday",
            b.flower_type || "Mixed Seasonal",
            b.colour || "Red",
            b.size || "Standard",
            Number(b.delivery_charge ?? 60),
            stock,
            b.description || "Fresh seasonal floral arrangement crafted by our master florists.",
            new Date().toISOString()
          );
        logActivity(user.name, "ADMIN_PRODUCT_ADDED", `Added floral product: ${b.name}`);
        return sendJson(res, 201, {
          product: db.prepare("SELECT * FROM products_table WHERE product_id = ?").get(resIns.lastInsertRowid),
        });
      }

      const adminProdMatch = pathname.match(/^\/api\/admin\/products\/(\d+)$/);
      if (method === "PUT" && adminProdMatch) {
        const id = Number(adminProdMatch[1]);
        const cur = db.prepare("SELECT * FROM products_table WHERE product_id = ?").get(id);
        if (!cur) return sendJson(res, 404, { error: "Product not found." });
        const b = await readJsonBody(req);
        const nextStock = b.stock !== undefined ? Math.max(0, Number(b.stock)) : cur.stock;
        const nextStatus = computeStockStatus(nextStock, b.stock_status || b.status);
        db.prepare(
          `UPDATE products_table SET name = ?, category = ?, occasion = ?, flower_type = ?, colour = ?,
           price = ?, stock = ?, stock_status = ?, description = ? WHERE product_id = ?`
        ).run(
          b.name ?? cur.name,
          b.category ?? cur.category,
          b.occasion ?? cur.occasion,
          b.flower_type ?? cur.flower_type,
          b.colour ?? cur.colour,
          b.price !== undefined ? Number(b.price) : cur.price,
          nextStock,
          nextStatus,
          b.description ?? cur.description,
          id
        );
        logActivity(user.name, "ADMIN_PRODUCT_UPDATED", `Updated ${b.name ?? cur.name} (Stock: ${nextStock}, Status: ${nextStatus})`);
        return sendJson(res, 200, { product: db.prepare("SELECT * FROM products_table WHERE product_id = ?").get(id) });
      }

      if (method === "DELETE" && adminProdMatch) {
        const id = Number(adminProdMatch[1]);
        const cur = db.prepare("SELECT * FROM products_table WHERE product_id = ?").get(id);
        if (!cur) return sendJson(res, 404, { error: "Product not found." });
        db.prepare("DELETE FROM products_table WHERE product_id = ?").run(id);
        logActivity(user.name, "ADMIN_PRODUCT_DELETED", `Removed product: ${cur.name}`);
        return sendJson(res, 200, { ok: true });
      }

      const adminOrderMatch = pathname.match(/^\/api\/admin\/orders\/(\d+)\/delivery$/);
      if (method === "PUT" && adminOrderMatch) {
        const id = Number(adminOrderMatch[1]);
        const cur = db.prepare("SELECT * FROM orders_table WHERE order_id = ?").get(id);
        if (!cur) return sendJson(res, 404, { error: "Order not found." });
        const { delivery_staff, delivery_slot, status, order_status } = await readJsonBody(req);
        const validStatuses = ["Confirmed", "Prepared", "Dispatched", "Delivered", "Cancelled"];
        const nextStatus = status || order_status || cur.status;
        if (!validStatuses.includes(nextStatus)) {
          return sendJson(res, 400, { error: "Invalid delivery status." });
        }
        const nextPayStatus = nextStatus === "Delivered" && cur.payment_status === "COD Pending" ? "Paid" : cur.payment_status;
        db.prepare(
          "UPDATE orders_table SET delivery_staff = ?, delivery_slot = ?, status = ?, payment_status = ? WHERE order_id = ?"
        ).run(
          delivery_staff ?? cur.delivery_staff,
          delivery_slot ?? cur.delivery_slot,
          nextStatus,
          nextPayStatus,
          id
        );
        logActivity(
          user.name,
          "DELIVERY_UPDATED",
          `Order ${cur.order_code}: status -> ${nextStatus}, staff -> ${delivery_staff ?? cur.delivery_staff}. Customer notified via Email/SMS.`
        );
        const updated = db.prepare("SELECT * FROM orders_table WHERE order_id = ?").get(id);
        return sendJson(res, 200, { order: hydrateOrders([updated])[0] });
      }

      if (method === "POST" && pathname === "/api/admin/health/simulate") {
        const { service } = await readJsonBody(req);
        if (service === "paymentGateway" || service === "deliveryService") {
          serviceHealth[service] = serviceHealth[service] === "Operational" ? "Unavailable" : "Operational";
          if (serviceHealth[service] === "Unavailable") {
            db.prepare(
              "INSERT INTO system_alerts (service_name, severity, message, created_at) VALUES (?, 'Critical', ?, ?)"
            ).run(
              service,
              `ALERT: ${service} became unavailable. Immediate administrator review required.`,
              new Date().toISOString()
            );
            logActivity("System Monitor", "SERVICE_OUTAGE_ALERT", `Admin notified: ${service} is Unavailable`);
          } else {
            logActivity("System Monitor", "SERVICE_RECOVERED", `${service} restored to Operational`);
          }
        }
        return sendJson(res, 200, { service_health: serviceHealth });
      }

      if (method === "POST" && pathname === "/api/admin/backup") {
        const file = createBackupSnapshot("admin-manual");
        return sendJson(res, 201, { file, message: `Backup snapshot ${file} saved successfully.` });
      }

      const backupFileMatch = pathname.match(/^\/api\/admin\/backup\/([a-zA-Z0-9._-]+\.json)$/);
      if (method === "GET" && backupFileMatch) {
        const resolved = path.resolve(BACKUP_DIR, backupFileMatch[1]);
        if (!resolved.startsWith(BACKUP_DIR) || !fs.existsSync(resolved)) {
          return sendJson(res, 404, { error: "Backup file not found." });
        }
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${backupFileMatch[1]}"`,
        });
        return res.end(fs.readFileSync(resolved));
      }

      if (method === "GET" && pathname === "/api/admin/db-tables") {
        const usersRows = db
          .prepare("SELECT user_id, name, email, '***scrypt-hashed***' AS password, role, mobile, is_verified, failed_attempts, created_at FROM users_table ORDER BY user_id ASC")
          .all();
        const productsRows = db.prepare("SELECT product_id, name, price, category, image_url, stock_status, stock, occasion, flower_type, colour FROM products_table ORDER BY product_id ASC").all();
        const ordersRows = db.prepare("SELECT order_id, order_code, user_id, recipient_name, delivery_address, gift_message, delivery_date, status, payment_method, payment_status, delivery_staff, total_amount FROM orders_table ORDER BY order_id DESC").all();
        const paymentsRows = db.prepare("SELECT id, tx_ref, user_id, amount, method, gateway_status, order_code, created_at FROM payments ORDER BY id DESC LIMIT 30").all();
        const reviewsRows = db.prepare("SELECT id, product_id, user_name, rating, comment, created_at FROM reviews ORDER BY id DESC LIMIT 30").all();
        const otpsRows = db.prepare("SELECT id, identifier, purpose, code, consumed FROM otps ORDER BY id DESC LIMIT 20").all();
        return sendJson(res, 200, {
          tables: {
            users_table: usersRows,
            products_table: productsRows,
            orders_table: ordersRows,
            payments: paymentsRows,
            reviews: reviewsRows,
            otps: otpsRows,
          },
        });
      }

      if (method === "POST" && pathname === "/api/admin/db-query") {
        const { sql } = await readJsonBody(req);
        const cleanSql = String(sql || "").trim().replace(/;+\s*$/, "");
        if (
          !/^SELECT\s+/i.test(cleanSql) ||
          /[;]|--|\/\*|\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|REPLACE|VACUUM)\b/i.test(cleanSql)
        ) {
          return sendJson(res, 400, { error: "Only single read-only SELECT statements are allowed in the SQL inspector." });
        }
        const rows = db.prepare(cleanSql).all().slice(0, 50);
        const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
        return sendJson(res, 200, { columns, rows });
      }

      if (method === "GET" && pathname === "/api/admin/export-csv") {
        const orders = db.prepare("SELECT * FROM orders_table ORDER BY order_id DESC").all();
        const header = "Order Code,Recipient,Delivery Date,Slot,Payment Method,Payment Status,Status,Delivery Staff,Total (Rs)\n";
        const rows = orders
          .map((o) =>
            [
              o.order_code,
              `"${String(o.recipient_name).replace(/"/g, '""')}"`,
              o.delivery_date,
              `"${o.delivery_slot}"`,
              o.payment_method,
              o.payment_status,
              o.status,
              `"${o.delivery_staff}"`,
              o.total_amount.toFixed(2),
            ].join(",")
          )
          .join("\n");
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="OFSS_Sales_Report.csv"',
        });
        return res.end(header + rows);
      }
    }

    return sendJson(res, 404, { error: "API route not found" });
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.message || "Request failed" });
  }
}

initDatabase();
if (fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith(".json")).length === 0) {
  createBackupSnapshot("startup");
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.pathname.startsWith("/api/")) {
    return handleApi(req, res, url);
  }
  return serveStaticFile(url.pathname, res);
});

server.listen(PORT, HOST, () => {
  console.log(`Online Florist Shop Storefront: http://localhost:${PORT}`);
  console.log(`Admin Backend Panel (Admin Only): http://localhost:${PORT}/admin`);
});
