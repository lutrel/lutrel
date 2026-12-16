// Generate one-time OPAQUE server secrets for @cloudflare/opaque-ts.
// Run:  bun apps/server/scripts/opaque-cf-bootstrap.ts
//
// These secrets are equivalent to the master OPAQUE server key — rotating either invalidates every
// registration. Keep them out of source control and back them up offline.

import { generateOpaqueSecrets } from "./server-secrets";

for (const [key, value] of Object.entries(await generateOpaqueSecrets()))
  console.log(`${key}=${value}`);
