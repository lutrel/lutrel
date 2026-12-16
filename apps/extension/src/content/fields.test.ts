// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import { isLoginField } from "./fields";

function page(html: string) {
  document.body.innerHTML = html;
}

const field = (selector: string) => {
  const input = document.querySelector<HTMLInputElement>(selector);
  if (!input) throw new Error(`No field ${selector}`);
  return isLoginField(input);
};

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("isLoginField", () => {
  it("finds the username and password of a sign-in form", () => {
    page(`<form>
      <input name="search" type="search">
      <input name="user" type="text">
      <input name="pass" type="password">
      <input name="remember" type="checkbox">
    </form>`);
    expect(field("[name=user]")).toBe(true);
    expect(field("[name=pass]")).toBe(true);
    expect(field("[name=search]")).toBe(false);
    expect(field("[name=remember]")).toBe(false);
  });

  it("finds the username step of a multi-step sign-in", () => {
    page(`<form><input name="identifier" type="text"><button>Next</button></form>`);
    expect(field("[name=identifier]")).toBe(true);
  });

  it("finds the email step and the field marked as the username", () => {
    page(`<form><input name="x" type="email"></form>
      <div><input id="a" autocomplete="username"><input id="b"></div>`);
    expect(field("[name=x]")).toBe(true);
    expect(field("#a")).toBe(true);
  });

  it("finds the password step of a multi-step sign-in", () => {
    page(
      `<form><input name="user" type="hidden" value="me"><input name="pass" type="password"></form>`,
    );
    expect(field("[name=pass]")).toBe(true);
  });

  it("leaves sign-up, one-time code and other text fields alone", () => {
    page(`<form id="signup">
      <input name="new-user" autocomplete="username">
      <input name="new-pass" type="password" autocomplete="new-password">
    </form>
    <form><input name="otp" autocomplete="one-time-code"></form>
    <form><input name="first"><input name="last"></form>
    <form><input name="comment"></form>`);
    expect(field("[name=new-pass]")).toBe(false);
    expect(field("[name=otp]")).toBe(false);
    expect(field("[name=first]")).toBe(false);
    expect(field("[name=comment]")).toBe(false);
  });

  it("skips hidden, disabled and read-only fields", () => {
    page(`<form>
      <input name="a" type="password" style="display: none">
      <input name="b" type="password" disabled>
      <input name="c" type="password" readonly>
    </form>`);
    expect(field("[name=a]")).toBe(false);
    expect(field("[name=b]")).toBe(false);
    expect(field("[name=c]")).toBe(false);
  });
});
