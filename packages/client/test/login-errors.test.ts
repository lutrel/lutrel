import { expect, it } from "vitest";
import * as login from "../src/login";
import * as register from "../src/register";

// The apps' error reports carry only the message, so it has to name the error.
it.each([
  login.LoginStartFailedError,
  login.LoginFinishFailedError,
  login.OpaqueLoginFailedError,
  login.DeviceLoginRejectedError,
  login.LoginThrottledError,
  login.LoginUnreachableError,
  register.RegistrationStartFailedError,
  register.RegistrationFinishFailedError,
])("%o says which error it is", (Failure) => {
  expect(new Failure().message).toBe(Failure.name);
});
