# GEN-Z Festival tickets

Customers must sign in before submitting a payment request. Each request is linked to that account, appears in its customer area, and shows its ticket with a QR code and download button after an admin approves it. Tickets use the GEN Z FESTIVAL black-and-red design and show the fixed TZS 15,000 price. Requests are saved in Supabase and the local ticket store. Admins can create approved tickets, approve or deny payment requests, view approved ticket QR codes, and scan each ticket once at the entrance.

## Run locally

1. Use Node.js 20.6 or newer.
2. Copy `.ENV.EXAMPLE` to `.env` and replace `ADMIN_PASSWORD` with a private password of at least 12 characters.
3. Run `npm install`, then `npm start`.
4. Open `http://localhost:3000` for the event page or `http://localhost:3000/admin` for the dashboard. The browser will ask for the admin username (`admin`) and password.

The customer pages and authenticated admin dashboard use the same Node server and ticket store. Ticket records are stored in `data/tickets.json` by default locally and `/var/data/tickets.json` on Render. Customer account password hashes and sessions are stored alongside them in `tickets.json.accounts.json`; raw passwords are never saved. Render's persistent disk must be mounted at `/var/data` for both files to survive restarts and deployments. The server logs the effective paths at startup. Set `DATA_FILE` to change the ticket data location.

Set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in the server environment to enable payment submissions. The server inserts `PAYMENT_NUMBER`, `PAYER_NAME`, and `STATUS` (`pending`) into the `GEN Z FESTIVAL PAYMENTS` table. Configure both values in Render's environment settings; keep the service-role key private and never expose it to browser code. Submissions return an error if Supabase is not configured or the insert fails.

Customer accounts use email and password. Passwords are stored as salted scrypt hashes, and sign-in sessions are stored in `${DATA_FILE}.accounts.json` (default: `data/tickets.json.accounts.json`), so keep this file on persistent storage as well. Accounts are not email-verified.

Camera access requires HTTPS when deployed (localhost is permitted for development). The scanner uses the browser's built-in `BarcodeDetector` when available and falls back to `jsQR` in browsers without it. The camera remains active between scans and can be stopped explicitly.

Admin access uses HTTP Basic authentication. Serve the app over HTTPS in production and use a strong, unique admin password.
