# Fit Mirror Backend

Node.js and Fastify API adapted from NaviPet. Fastify route schemas generate Swagger UI at `/docs/` and OpenAPI JSON at `/docs/json`.

## Run locally

Use Node 22 or later. Copy `.env.example` to `.env` and enter the keys for the same Supabase project the Fit Mirror app uses. Use the publishable or legacy anon key for `SUPABASE_ANON_KEY`. Use the server secret or legacy service-role key for `SUPABASE_SERVICE_ROLE_KEY`. The server key is needed for account lookup, logout, password recovery, and avatar storage. Keep it in the backend environment.

Run `npm ci`, `npm run build`, and `npm start`. The default local port is 3000.

## Supabase setup

1. Review and apply the SQL in `supabase/migrations` to the existing Fit Mirror project. It expects `public.profiles` to contain `id` and `full_name`. Keep the existing owner-only profile update policy and allow authenticated users to read their own rows.
2. In Authentication → Hooks, enable the Custom Access Token Hook and select `public.fit_mirror_access_token_hook`. This marks regular and recovery tokens separately. Sign in again after enabling it.
3. In Auth email templates, include `{{ .Token }}` for signup confirmation, password recovery, and email change so users can enter codes. Enable email confirmation for this API’s signup flow and review the secure email change setting. With secure email change enabled, both addresses may need confirmation.
4. Use a Fit Mirror test account to check login, token refresh, profile, email codes, and password reset before connecting the frontend.

## Render Free

For a new deployment use **New → Blueprint**, select this repo on `main`, and review the generated web service. The Blueprint specifies `plan: free`. For an existing Web Service, use **Node**, the **Free** instance, build command `npm ci --include=dev && npm run build`, start command `npm start`, and health check path `/health`. Add the Supabase values from the example and set `DOCS_ENABLED=true`. The Fit Mirror Vercel site and local Vite URL (port 5173) are allowed. Add any other frontend origins to `CORS_ORIGINS` as a comma-separated list of exact origins.

Open `/docs/` on the deployed service. Execute `POST /auth/login`, copy the returned `accessToken`, and paste it into **Authorize**. Then try `GET /auth/me` or `GET /profiles/me`. For password reset, use the recovery code from `POST /auth/forgot-password` with `POST /auth/verify-otp` and use the recovery access token to call `POST /auth/reset-password`.

Fit Mirror profile writes use `full_name` for the display name and support avatar uploads. Signup keeps NaviPet's first and last name fields and omits the campus role.
