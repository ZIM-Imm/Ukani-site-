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
