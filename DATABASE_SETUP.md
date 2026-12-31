# Kore Bench Database Setup (Postgres)

Kore Bench connects to a plain PostgreSQL database via the `pg` driver. It can use PostgreSQL on the same server or a managed provider; no Neon-specific driver or service is required. There is no Supabase, Docker, or PostgREST layer — the Next.js server is the only thing that talks to the database, and it enforces tenant isolation itself (see the RLS note below).

## 1. Set your connection string

Create `.env.local` in the repo root (already gitignored) with at least:

```env
DATABASE_URL=postgresql://user:password@127.0.0.1:5432/kore_bench
SESSION_SECRET=<64-char hex, see below>
LOCAL_API_TOKEN=<long random token>
```

Generate random secrets with:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Use a URL-encoded password in `DATABASE_URL` if it contains reserved URL characters. A local PostgreSQL connection does not need `sslmode=require`.

## Self-hosted deployment (Ubuntu/Debian, systemd, Cloudflare Tunnel)

This setup runs PostgreSQL and the Next.js server on your VPS. `cloudflared` sends public HTTPS traffic to the app on `127.0.0.1:3000`; neither the app port nor PostgreSQL needs to be exposed publicly. Install Node.js 20.9 or newer (Node 22 LTS recommended), npm, Git, PostgreSQL, and PostgreSQL's contrib extensions (the migrations use `uuid-ossp`). Install Node/npm system-wide so systemd can find them; verify with `node --version` and `npm --version`.

```bash
sudo apt update
sudo apt install -y git postgresql postgresql-contrib
```

### Clone the repository and create the database

Use a dedicated, unprivileged service account. Configure a read-only GitHub deploy key for it if the repository is private:

```bash
sudo useradd --system --user-group --home-dir /opt/kore-bench --shell /usr/sbin/nologin korebench
sudo install -d -o korebench -g korebench /opt/kore-bench
sudo -u korebench git clone <GITHUB_SSH_URL> /opt/kore-bench
```

Create a separate PostgreSQL login and database (replace the database/user names if desired):

```bash
sudo -u postgres createuser --pwprompt kore_bench_app
sudo -u postgres createdb --owner=kore_bench_app kore_bench
```

Create `/opt/kore-bench/.env.local` on the server, owned by `korebench` and readable only by that account. Do not copy your development `.env.local` or commit production secrets:

```env
DATABASE_URL=postgresql://kore_bench_app:URL_ENCODED_PASSWORD@127.0.0.1:5432/kore_bench
SESSION_SECRET=<64-character-hex-secret>
LOCAL_API_TOKEN=<long-random-token>
DARAJA_CONFIG_ENCRYPTION_KEY=<64-character-hex-key>
```

Generate `SESSION_SECRET` and `DARAJA_CONFIG_ENCRYPTION_KEY` independently with the Node command above. `DARAJA_CONFIG_ENCRYPTION_KEY` is required if you use encrypted Daraja or SMTP credentials; keep it backed up and unchanged. Keep optional integration credentials (for example TextSMS) in this server-only file too. If using the delivery embed, set `DELIVERY_EMBED_ALLOWED_ORIGINS` here before building; changing it later requires a rebuild.

```bash
sudo chown korebench:korebench /opt/kore-bench/.env.local
sudo chmod 600 /opt/kore-bench/.env.local
cd /opt/kore-bench
sudo -u korebench npm ci
sudo -u korebench npm run db:migrate
sudo -u korebench npm run build
sudo -u korebench npm run db:bootstrap
```

Bootstrap creates the initial platform super-admin; enter its password at the hidden prompt. Back up the database before applying migrations to an existing installation.

### Run the app with systemd

Create `/etc/systemd/system/kore-bench.service` (change `/usr/bin/npm` to the result of `command -v npm` if npm is installed elsewhere):

```ini
[Unit]
Description=Kore Bench Next.js application
After=network.target postgresql.service
Wants=postgresql.service

[Service]
Type=simple
User=korebench
Group=korebench
WorkingDirectory=/opt/kore-bench
Environment=NODE_ENV=production
EnvironmentFile=/opt/kore-bench/.env.local
ExecStart=/usr/bin/npm start -- --hostname 127.0.0.1 --port 3000
Restart=on-failure
RestartSec=5
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
```

Enable and check the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now kore-bench
sudo systemctl status kore-bench
curl -I http://127.0.0.1:3000
```

In the Cloudflare Zero Trust tunnel's public hostname route, point your hostname to `http://127.0.0.1:3000`. Ensure `cloudflared` runs on this VPS and that the route targets loopback; do not open ports 3000 or 5432 to the internet. TLS is terminated by Cloudflare for the public hostname.

### Deploy updates with `git pull`

After the desired changes have been committed and pushed to GitHub, pull them on the server. This sequence causes brief downtime while the app is rebuilt; stop before proceeding if the database backup or any command fails:

```bash
set -e
sudo systemctl stop kore-bench
cd /opt/kore-bench
sudo -u korebench git pull --ff-only origin main
sudo -u korebench npm ci
sudo -u korebench npm run db:migrate
sudo -u korebench npm run build
sudo systemctl start kore-bench
sudo systemctl --no-pager --full status kore-bench
```

Check service logs with `sudo journalctl -u kore-bench -n 100 --no-pager`. Keep the `.env.local` file and PostgreSQL data directory out of Git and include the database in your regular backup plan.

### Daraja credentials in the server environment (single outlet)

For a single-property deployment, Daraja can be configured from the server's ignored `.env.local` file instead of the Property Settings form. This configuration is explicitly bound to one property and outlet; it is not returned to the browser and takes precedence over database Daraja settings for that exact pair. Do not commit this file or copy its secrets into chat.

On the server, find the IDs for the property and its restaurant outlet:

```bash
sudo -u postgres psql -d kore_bench -c "
SELECT p.id AS property_id, o.id AS outlet_id, p.name AS property, o.name AS outlet
FROM properties p
JOIN outlets o ON o.property_id = p.id
ORDER BY p.name, o.name;"
```

Configure Daraja for each property outlet in **Property Settings → M-Pesa / Daraja Configuration**. Consumer credentials, passkey, shortcode, environment, and callback URL are stored per outlet; credentials and the generated callback secret are encrypted at rest. The server must have `DARAJA_CONFIG_ENCRYPTION_KEY` set to a 32-byte hexadecimal key to save or read encrypted credentials. This key protects the database credentials and is not a shared Daraja account configuration.

Property admins can configure outgoing mail in **Property Settings → Report email**. SMTP credentials are stored per property; the password is encrypted at rest with `DARAJA_CONFIG_ENCRYPTION_KEY` and is never returned to the browser. Keep that key unchanged and backed up, or encrypted mail credentials cannot be read. Add contacts with a group name, send a test email, then email PDF versions of exportable reports to selected contacts or groups. Port 465 uses SSL/TLS and port 587 uses STARTTLS. IMAP and POP3 are not used for sending.

## 2. Apply migrations

SQL schema files live in `db/migrations/*.sql`, applied in filename order and tracked in a `schema_migrations` table so re-runs are safe:

```powershell
npm run db:migrate
```

The public landing-page demo form stores contact details in `marketing_leads` via `POST /api/leads`; it records sales leads only and does not create user accounts. Apply the migrations before enabling lead capture.

Migration `036_one_open_shift_per_outlet_area.sql` enforces one open shift per outlet and work area. Stations within the same outlet share a shift; separate outlets (such as a restaurant, bar, gym, or front desk) have separate shifts. If the migration reports existing duplicate open shifts, close those shifts before rerunning `npm run db:migrate`.

Migration `037_purchases.sql` adds the separate **Purchases** workspace. Staff with stock-management permission can save editable drafts, mark them ordered, and receive all lines at once; receiving posts the quantities to Central Store and records stock movements in the same transaction. New items added there are stock-only supplies (name and unit), not POS products. Purchase reports support daily, weekly, and custom date ranges; **Export PDF** opens the browser print dialog, where users can print or choose **Save as PDF**. Apply migrations before using the workspace.

Migration `039_property_email.sql` adds each property's SMTP configuration and grouped email contacts. Property admins manage mailbox settings and contacts in **Property Settings**; report senders select saved contacts/groups from **Reports & Analytics** or **Purchases**. The report email is a generated PDF attachment. Apply the migration before using email settings.

### Home delivery

Migration `041_home_delivery.sql` creates the delivery settings, paid order workflow, KDS tickets, rider locations, customer tracking events, and SMS outbox. Apply migrations before enabling **Home Delivery**. Configure each outlet's pickup pin, service radius, flat delivery fee, and rider speed in the delivery workspace. Assign the `delivery:manage` permission to operations staff and `delivery:rider` to each rider.

To embed an outlet's storefront in an external website, configure the exact HTTPS origins that may frame the checkout and tracking pages before running `npm run build`. Rebuild and redeploy whenever this allowlist changes:

```env
DELIVERY_EMBED_ALLOWED_ORIGINS=https://restaurant.example.com,https://www.restaurant.example.com
```

Origins must include the scheme and must not include a path. Unlisted origins cannot frame the order or tracking pages. Add this snippet to the partner website, replacing the host and outlet UUID:

```html
<script async
  src="https://YOUR-KOREBENCH-HOST/delivery-embed.js"
  data-outlet-id="OUTLET-UUID"
  data-height="900"></script>
```

The script creates a responsive iframe, enables geolocation for the delivery map, and adjusts its height as checkout/tracking content changes. The iframe calls Kore Bench APIs from Kore Bench's own origin, so the embed does not require permissive cross-origin API access. If the partner website has a restrictive `Content-Security-Policy`, it must allow the Kore Bench host in `script-src` and `frame-src`; if its `Permissions-Policy` blocks geolocation, allow it for the embedded Kore Bench origin.

Delivery SMS uses the TextSMS POST endpoint. Set these server-only environment variables; never expose or commit them:

```env
TEXTSMS_API_KEY=<API key from the TextSMS client portal>
TEXTSMS_PARTNER_ID=<partner ID from the TextSMS client portal>
TEXTSMS_SHORTCODE=<approved sender ID / shortcode>
DELIVERY_SMS_CRON_SECRET=<long random secret>
```

Configure a trusted scheduler to send `POST https://<your-app>/api/delivery/sms/dispatch` with `Authorization: Bearer <DELIVERY_SMS_CRON_SECRET>` every few minutes. The endpoint sends up to 20 queued messages per run, retries transient failures with backoff (up to five attempts), and reports sent/failed counts. Keep the scheduler secret private and invoke it only over HTTPS. TextSMS's documented API endpoint is `https://sms.textsms.co.ke/api/services/sendsms/`; provider credentials and delivery credits are managed in the TextSMS portal. Outgoing SMS requires a funded provider account and an approved sender ID.

### DigiTax catalog registration

Apply migrations before deploying code that adds or changes database-backed features. Migration `032_digitax_catalog_registration.sql` stores each catalog item's DigiTax profile, registration ID, and sync status.

In the app, enable DigiTax and save the sandbox API key in Property Settings. Add sale items in **Catalog** using an active, completed DigiTax profile: finished products require stock tracking, while services are non-stock items. KoreBench assigns the SKU as the barcode and registers the item with DigiTax. Check the per-item sync status; use **Sync KoreBench items to DigiTax** or the item's retry action if registration is pending or failed. The reverse **Import items from DigiTax** flow remains available for products already registered there and requires a barcode for safe matching.

### Restaurant eTIMS issuing permission

Only a role explicitly assigned **Issue eTIMS receipts** (`restaurant:fiscalize`) can issue a paid restaurant bill to DigiTax. In **Roles & Permissions**, create an **eTIMS Issuer** role with that permission and assign it only to the designated staff member. A wildcard administrator role does not implicitly grant fiscal signing. The issuer can review settled bills in Restaurant & Bar, confirm optional customer details, issue the receipt, and reprint or verify a confirmed receipt. Pending or unknown issues must be verified with DigiTax before retrying.

### Casual payroll

Migration `033_casual_payroll.sql` creates a property-scoped casual worker register and weekly payroll folios. The **Casual Payroll** workspace lets administrators and accountants maintain worker IDs, departments, phone numbers, daily rates, and active status; record attendance for each Sunday-to-Saturday day; and track deductions, partial or full payments, worker signatures, notes, department subtotals, balances owed, and folio sign-offs. Use **Print / Export PDF** on a weekly folio to open the browser print dialog; print it directly or choose **Save as PDF**. Folio numbers are generated per property. The migration and role setup grant `payroll:manage` to administrator and accountant roles; administrator roles with full (`*`) permissions already have access. Apply migrations before using this workspace.

## 3. Create the platform super admin

There is no seed/demo data. Apply the migrations, then run the interactive bootstrap once to create the platform super-admin login. It does not create a tenant company, property, outlet, or demo data. The password prompt is hidden:

```powershell
npm run db:migrate
npm run db:bootstrap
```

You'll be prompted for the super-admin name, email, and password twice; password input is hidden. Bootstrap refuses to create another platform super admin if one already exists. Do not send the password in chat or commit it to source control.

### Recover access to an existing super admin

If login reports invalid credentials, reset the existing account's password from the server directory using the database connection in `.env.local`:

```bash
npm run db:reset-super-admin-password
```

Enter the existing super-admin email, type `RESET` to confirm the account, then enter and retype a new password. Input is hidden, the stored password remains bcrypt-hashed, and existing sessions are revoked. This command updates only the matching active super-admin; it does not create another account.

### Manage Postgres visually

For PostgreSQL, use **DBeaver Community** (Windows, macOS, or Linux) or **pgAdmin 4**. On the VPS, connect locally with the host, database, username, and password from `DATABASE_URL`; use no SSL for a loopback connection. For remote administration, prefer an SSH tunnel rather than exposing PostgreSQL publicly. Never paste the connection string into chat or expose it in a screenshot. Use a least-privilege account for routine browsing, and avoid editing production data directly unless you have a backup and understand the related application constraints.

## 4. Create your first property

Sign in at `/login` with the platform super-admin email and password. The platform workspace lets you create a company, its first property, outlet and station, and the first property administrator in one transaction. The new property administrator can then sign in and manage that tenant; the platform super admin is not assigned access to tenant data.

Cashier sessions reserve every outlet covered by the cashier's assignments until logout or session expiry. A second cashier cannot sign in while any of those outlets are reserved. Cashiers already signed in when this restriction is deployed must sign in again to establish their outlet reservations. POS and reservation shifts remain separate, and each outlet can have only one recorded shift per area, business date, and period.

## Tenant isolation (RLS) without Supabase Auth

Since there's no `auth.uid()` / PostgREST layer, every table still has Postgres Row-Level Security enabled, but the policies key off a session-local variable, `app.current_user_id`, instead. The server sets this with `SELECT set_config('app.current_user_id', '<user id>', true)` inside the same transaction as each authenticated request (see `withUserContext()` in `src/lib/db/postgres.ts`) so a bug in application code can't accidentally leak another tenant's rows — the database still blocks it.

## Adding more migrations

Add new files to `db/migrations/` with the next sequential number prefix (e.g. `010_something.sql`) and re-run `npm run db:migrate`; only new files are applied.
