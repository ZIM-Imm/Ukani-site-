# Signature Properties website

- `/` public website: listings with photos, search, shortlist, compare, enquiries
- `/admin` staff back end:
  - **Super Admin**: everything below, plus adding and managing users
  - **Admin**: leads pipeline (CRM) with notes, viewings, listings and photos, website text and main photo

Run locally: `npm install` then `npm run dev` (in-memory database; Super Admin / change-me-now).

Deploy: Render Blueprint (`render.yaml`). Set `SUPER_ADMIN_USERNAME` and `SUPER_ADMIN_PASSWORD` in the Render dashboard;
the Super Admin account is created on first start. Listings and photos in `seed/` are loaded once into an empty database.
