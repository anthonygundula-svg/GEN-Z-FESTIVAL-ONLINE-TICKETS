# GEN-Z Festival tickets

Customers must sign in before submitting a payment request. Each request is linked to that account, appears in its customer area, and shows its ticket with a QR code and download button after an admin approves it. Tickets use the GEN Z FESTIVAL black-and-red design and show the fixed TZS 15,000 price. Requests are saved in Supabase and the local ticket store. Admins can create approved tickets, approve or deny payment requests, view approved ticket QR codes, and scan each ticket once at the entrance.

## Run locally

1. Use Node.js 20.6 or newer.
2. Copy `.ENV.EXAMPLE` to `.env` and replace `ADMIN_PASSWORD` with a private password of at least 12 characters.
3. Run `npm install`, then `npm start`.
4. Open `http://localhost:3000` for the event page or `http://localhost:3000/admin` for the dashboard. The browser will ask for the admin username (`admin`) and password.

The customer pages and authenticated admin dashboard use the same Node server and ticket store. Local development uses `data/tickets.json` and its `.accounts.json` companion. The Render free web service stores tickets, salted password hashes, and sessions in Supabase, so data survives deploys and service sleep without a paid persistent disk. The free web service may sleep when idle; Supabase data remains available. Raw passwords are never saved.

Before deploying, run `supabase/migrations/20261217150000_festival_app_state.sql` in the Supabase SQL Editor. Set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in Render's environment settings and set `DATA_STORE=supabase`. Keep the service-role key private and never expose it to browser code. This private table stores ticket records, customer account hashes, and sessions. The server also inserts `PAYMENT_NUMBER`, `PAYER_NAME`, `NAME OF CUSTOMER`, `WHATSAPP NUMBER`, and `STATUS` (`pending`) into the existing `GEN Z FESTIVAL PAYMENTS` table for payment submissions. Ensure those customer-name and WhatsApp columns exist with those exact names in Supabase.

For local development, leave `DATA_STORE=file` or omit it. Customer accounts use email and password; password hashes use salted scrypt. Accounts are not email-verified.

Camera access requires HTTPS when deployed (localhost is permitted for development). The scanner uses the browser's built-in `BarcodeDetector` when available and falls back to `jsQR` in browsers without it. The camera remains active between scans and can be stopped explicitly.

Admin access uses HTTP Basic authentication. Serve the app over HTTPS in production and use a strong, unique admin password.
