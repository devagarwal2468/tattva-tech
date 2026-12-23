# Deploying Tattva Tech

- **Frontend** (`client/`): Cloudflare Pages → https://tattvatechsolutions.in (already live)
- **Backend** (`server/`): Node/Express API → **Render** (see step 2; Vercel needs a paid plan for commercial use)
- **Database**: MongoDB Atlas · **Files** (images, resumes): Cloudinary · **Email**: any SMTP (optional)

The frontend works without the backend, but then the contact form, careers, admin panel and
CMS content do not. Until step 4 below is done, the live site's forms cannot submit.

---

## 1. MongoDB Atlas

1. Atlas → your cluster → **Database Access** → add a user with a long random password,
   role *Read and write to any database* (or only `tattva_tech_db`).
2. **Network Access** → add `0.0.0.0/0` (Render/Vercel use changing IPs; the strong DB
   password is what protects the database).
3. **Connect → Drivers** → copy the `mongodb+srv://…` string, put the user/password in and
   add the database name: `…mongodb.net/tattva_tech_db?retryWrites=true&w=majority`.

## 2. Backend on Render (chosen 23 Dec 2026)

1. render.com → sign in with GitHub → **New → Web Service** → repo `devagarwal2468/tattva-tech`.
2. Settings: **Branch** `main` · **Root Directory** `server` · **Runtime** Node ·
   **Build Command** `npm ci` · **Start Command** `npm start` · **Region** Singapore (closest to India).
3. **Instance type:** *Free* sleeps after 15 min without visitors (next request waits ~1 min);
   *Starter* (paid) never sleeps. Render itself says Free is not meant for production.
4. **Environment Variables** — see `server/.env.example`:

   | Name | Value |
   |---|---|
   | `NODE_ENV` | `production` |
   | `MONGODB_URI` | Atlas string from step 1 |
   | `JWT_SECRET` | click Render's **Generate** button (random value) |
   | `CLOUDINARY_CLOUD_NAME` / `CLOUDINARY_API_KEY` / `CLOUDINARY_API_SECRET` | Cloudinary dashboard |
   | `SMTP_USER`, `SMTP_PASS`, `COMPANY_HEAD_EMAIL`, `HR_EMAIL` | optional, for email alerts (Gmail: App Password) |

   `CORS_ORIGINS` can stay unset: the defaults already allow tattvatechsolutions.in, www and
   *.tattva-tech.pages.dev. `MAX_UPLOAD_MB` defaults to 4 (Render allows up to 15).
5. **Advanced → Health Check Path** `/api/health`. Deploy.
6. Check `https://<service>.onrender.com/api/health` → `"db":"connected"`.
7. (Optional) Render → Settings → Custom Domains → `api.tattvatechsolutions.in`; add the CNAME it shows
   in Cloudflare DNS (proxy status *DNS only*).

**Vercel:** the code also runs on Vercel (`server/vercel.json`), but Vercel's free Hobby plan is for
non-commercial personal use only, so a company site needs Vercel Pro (or written OK from Vercel Support).

## 3. Create the admin account (there is no sign-up page on purpose)

On any computer with Node 20+ and this repo:

```bash
cd server && npm ci
# put MONGODB_URI (production Atlas string) in server/.env, or prefix it to the command
ADMIN_PASSWORD='a-long-unique-password' npm run create-admin -- --email you@tattvatechsolutions.in --name "Your Name"
```

The command also lists every other admin account in the database. Delete any you do not
recognise (e.g. the old default `admin@tattvaatech.com`, or accounts made through the old
public sign-up endpoint): `npm run delete-admin -- --email someone@example.com`.

If the database was used by the old backend, remove its auto-inserted sample records
(4 job openings with salaries, 4 case studies with invented clients, 3 articles by invented
authors). Dry run first, then apply:

```bash
npm run remove-demo-content
npm run remove-demo-content -- --apply
```

## 4. Connect the frontend to the backend

Cloudflare → Workers & Pages → `tattva-tech` → **Settings → Environment variables** (Production):

```
VITE_API_BASE_URL = https://<service>.onrender.com/api     # or https://api.tattvatechsolutions.in/api
```

Then **redeploy** the Pages project (Vite bakes the value in at build time).
Cloudflare build settings: root `client`, build command `npm ci && npm run build`, output `dist`.
`client/public/_headers` adds the security headers (CSP, HSTS, no framing).

## 5. Check after deploy (5 minutes)

- `https://<api>/api/health` → `{"status":"healthy","db":"connected"}`
- `https://<api>/api/contact` → **401** (enquiries are private)
- Site → contact form → success message; admin panel → *Client Enquiries* shows it
- Careers: post a job in admin → apply with a small PDF → appears in *Candidate Applications*;
  *Download* works (needs Cloudinary)
- Browser console on the live site: no red errors / CSP messages

## Local development

```bash
cd server && cp .env.example .env    # fill MONGODB_URI (local or Atlas) + JWT_SECRET; NODE_ENV=development
npm ci && npm run dev                # http://localhost:5000
cd ../client && npm ci && npm run dev  # http://localhost:5173 (proxies /api to :5000)
```

Tests: `cd server && npm test` (67 API tests, in-memory MongoDB) · browser suites with Chrome
(no Cloudinary needed): `cd qa && npm install && node run-e2e.mjs && node admin-e2e.mjs && node public-e2e.mjs`.
