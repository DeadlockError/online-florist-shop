# FloraCraft — Online Florist Shop System (OFSS)

A full-stack online florist storefront and admin management web application built with zero external npm dependencies, featuring **Email OTP two-step verification** for registration and sign-in.

## Live Demonstration Links

- **Storefront (Live Demo):** https://online-florist-shop.onrender.com/
- **Admin Panel:** https://online-florist-shop.onrender.com/admin

## Tech Stack

- **Backend:** Node.js (`>=24.0.0`) using built-in modules (`node:http`, `node:crypto`, `node:fs`, `node:path`, `node:net`, `node:tls`, and `fetch()`)
- **Database:** SQLite via Node.js native `node:sqlite` (`DatabaseSync` in `ofss.db` with WAL mode and JSON backup snapshots)
- **Frontend:** Vanilla HTML5, CSS3, and JavaScript (`public/`)
- **Security & Auth:** Salted `scrypt` password hashing, HMAC-SHA256 `HttpOnly` session cookies, 3-attempt account lockout, and 6-digit Email OTP 2FA
- **OTP Email Platform:** **Brevo** (`https://app.brevo.com/`) via the Brevo v3 Transactional Email HTTP API (`POST https://api.brevo.com/v3/smtp/email`), with optional SMTP fallback
- **Deployment:** Render (Web Service)

## Key Features

- Floral catalogue with search, category pills, occasion/flower/colour filters, budget slider, and customer reviews
- Persistent cart drawer, promo codes (`SAGAR2026`, `BLOOM10`), 5% GST breakup, and 3-step checkout with payment reconciliation
- Email-only 6-digit OTP verification on customer registration, registered customer sign-in, and password reset
- Separate Admin Backend Panel (`/admin`) for product inventory CRUD, order/delivery tracking, SQLite inspector, health alerts, backups, and CSV export

## Environment Variables (OTP & Deployment)

Set these variables in `.env` locally (see `.env.example`) or in your hosting environment (e.g., Render):

```env
NODE_VERSION=24
BREVO_API_KEY=your-brevo-api-key
BREVO_SENDER_EMAIL=your-verified-sender@example.com
BREVO_SENDER_NAME=FloraCraft
OFSS_SECRET=your-random-64-char-secret
```

## Run Locally

```bash
npm start
```

Open `http://localhost:5000` for the storefront and `http://localhost:5000/admin` for the admin panel.
