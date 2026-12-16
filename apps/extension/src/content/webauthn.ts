// The page's own world (MAIN), at document_start, before the page's scripts: it wraps
// navigator.credentials.create and get, and gets no extension API and no vault data (apps/extension/CLAUDE.md, Passkeys).
import { installWebAuthnWrapper } from "./webauthn-wrapper";

installWebAuthnWrapper(window);
