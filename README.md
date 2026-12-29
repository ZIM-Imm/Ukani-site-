# ukani site

Website and admin panel for Ukani Mobile Detailing, Lusaka.

- `/` public website (services, prices, results, FAQ, booking form)
- `/admin` admin panel: bookings, customers, jobs, website content, password

## Run locally
    npm install
    npm run dev        # in-memory database, admin@example.com / change-me-now

## Deploy on Render
Use the `render.yaml` Blueprint. It creates the web service and a Postgres database.
Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in the Render dashboard; the first admin
account is created from them on first start. Change the password later in Admin > Account.

## Booking alerts
Every booking is emailed to the address in Admin > Account > Booking alerts (default: the site's contact email).
1. Create a free account at resend.com **using the address that should receive the alerts**. Without a verified
   domain, Resend only delivers to the account's own email.
2. Create an API key and add it in Render as `RESEND_API_KEY`.
3. Use "Send a test" in Admin > Account.

To send to any address, verify a domain in Resend and set `ALERT_FROM`, e.g. `Ukani <bookings@yourdomain.com>`.

## Visitor counter
Admin > Visitors. Counts one visitor per browser per day (Lusaka time), page views, WhatsApp taps and sources.
Add `?utm_source=instagram` to a shared link to track it. No cookies, names or IP addresses are stored.
