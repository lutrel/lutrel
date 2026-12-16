import {
  type Credentials,
  type FillReply,
  isExtensionPage,
  isFillCodeMessage,
  isFillMessage,
  type Sender,
} from "../shared/protocol";
import { autocomplete, inputs, passwordField, TEXT_TYPES, usernameField } from "./fields";

/** Sets the value as typing would, so the page's own handlers (React and the like) see it. */
function setValue(input: HTMLInputElement, value: string) {
  const view = input.ownerDocument.defaultView;
  // The prototype's setter: a page may have shadowed the element's own `value` to track edits.
  if (!view || !Reflect.set(view.HTMLInputElement.prototype, "value", value, input))
    input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

/**
 * Fills one login into the page's sign-in form: the password field and the username next to it
 * (a form that asks for the username first gets that alone). `anchor`: the field the inline menu
 * was opened on, whose form it fills. False when it found no field.
 */
export function fillLogin(
  doc: Document,
  { username, password }: Credentials,
  anchor?: HTMLInputElement,
): boolean {
  const passwordInput = passwordField(anchor?.form ?? doc);
  const scope = passwordInput?.form ?? anchor?.form ?? doc;
  const usernameInput =
    anchor && anchor.type !== "password" ? anchor : usernameField(scope, passwordInput);
  if (usernameInput && username) setValue(usernameInput, username);
  if (passwordInput && password) setValue(passwordInput, password);
  return Boolean((usernameInput && username) || (passwordInput && password));
}

const CODE_HINT = /one.?time|otp|2fa|mfa|two.?factor|verif|security.?code|auth.*code|^code$|token/i;

function hintsAtCode(input: HTMLInputElement): boolean {
  const labels = [input.name, input.id, input.placeholder, input.getAttribute("aria-label") ?? ""];
  return labels.some((label) => CODE_HINT.test(label));
}

/**
 * Fills a TOTP code into the page's one-time-code field: one box per digit, the field marked
 * `one-time-code`, else one whose name, id, placeholder or label says code. False when none.
 */
export function fillCode(doc: Document, code: string): boolean {
  const fields = inputs(doc).filter(
    (input) => TEXT_TYPES.has(input.type) || input.type === "number",
  );
  const boxes = fields.filter((input) => input.maxLength === 1);
  if (boxes.length === code.length) {
    boxes.forEach((box, index) => setValue(box, code[index]!));
    return true;
  }
  const field =
    fields.find((input) => autocomplete(input).includes("one-time-code")) ??
    fields.find(hintsAtCode);
  if (!field) return false;
  setValue(field, code);
  return true;
}

/** The extension's own identity, to tell its pages from a web page's scripts. */
export type Extension = { id: string; origin: string };

/**
 * The content script's messages: a fill of a login or of its TOTP code from an extension page (never
 * a web page's script), for the origin the page still has (the tab may have navigated since the
 * popup read it). Undefined for any other message, so it gets no answer.
 */
export function handleFill(
  message: unknown,
  sender: Sender,
  extension: Extension,
  doc: Document,
  anchor?: HTMLInputElement,
): FillReply | undefined {
  const fill = isFillMessage(message)
    ? { origin: message.fill.origin, run: () => fillLogin(doc, message.fill, anchor) }
    : isFillCodeMessage(message)
      ? { origin: message.fillCode.origin, run: () => fillCode(doc, message.fillCode.code) }
      : undefined;
  if (!fill || !isExtensionPage(sender, extension.id, extension.origin)) return undefined;
  if (fill.origin !== doc.location.origin) return { filled: false, reason: "moved" };
  return fill.run() ? { filled: true } : { filled: false, reason: "no_form" };
}
