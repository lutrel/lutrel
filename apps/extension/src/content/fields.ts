// Which inputs on a page belong to a sign-in: shared by the fill and the inline menu.

export const TEXT_TYPES = new Set(["text", "email", "tel", ""]);

export function usable(input: HTMLInputElement): boolean {
  if (input.disabled || input.readOnly || input.type === "hidden") return false;
  const style = input.ownerDocument.defaultView?.getComputedStyle(input);
  return style?.display !== "none" && style?.visibility !== "hidden";
}

export function inputs(scope: ParentNode): HTMLInputElement[] {
  return [...scope.querySelectorAll("input")].filter(usable);
}

export const autocomplete = (input: HTMLInputElement) => input.autocomplete.toLowerCase();

export function passwordField(scope: ParentNode): HTMLInputElement | undefined {
  const fields = inputs(scope).filter((input) => input.type === "password");
  // A sign-up or change form also has new-password fields: the current one is the sign-in's.
  return (
    fields.find((input) => autocomplete(input).includes("current-password")) ??
    fields.find((input) => !autocomplete(input).includes("new-password")) ??
    fields[0]
  );
}

const USERNAME_HINT = /user|login|e-?mail|account|identifier|signin/i;

function hintsAtUsername(input: HTMLInputElement): boolean {
  const labels = [input.name, input.id, input.placeholder, input.getAttribute("aria-label") ?? ""];
  return input.type === "email" || labels.some((label) => USERNAME_HINT.test(label));
}

/**
 * The username field: `autocomplete="username"`, else the last text field before the password.
 * Without a password (a form that asks for the username first): an email field, else one whose
 * name, id, placeholder or label says user, login or email.
 */
export function usernameField(
  scope: ParentNode,
  password: HTMLInputElement | undefined,
): HTMLInputElement | undefined {
  const fields = inputs(scope).filter((input) => TEXT_TYPES.has(input.type));
  const named = fields.find((input) => autocomplete(input).includes("username"));
  if (named || !password)
    return (
      named ??
      fields.find((input) => input.type === "email") ??
      (fields.length === 1 ? fields.find(hintsAtUsername) : undefined)
    );
  return fields
    .filter((input) => input.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING)
    .at(-1);
}

/**
 * Whether the inline menu belongs on this input: a current-password field, the username field of
 * a sign-in form, or the one username field of a step that asks for it first (multi-step sign-in).
 */
export function isLoginField(input: HTMLInputElement): boolean {
  if (!usable(input)) return false;
  const marks = autocomplete(input);
  if (marks.includes("new-password") || marks.includes("one-time-code")) return false;
  if (input.type === "password") return true;
  if (!TEXT_TYPES.has(input.type)) return false;
  if (marks.includes("username")) return true;
  const scope = input.form ?? input.ownerDocument;
  const password = passwordField(scope);
  if (password && autocomplete(password).includes("new-password")) return false;
  return usernameField(scope, password) === input;
}
