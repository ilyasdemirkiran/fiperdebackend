import {beforeEach, describe, expect, it} from "bun:test";
import {
  LOGIN_MAX_FAILS_PER_NETWORK,
  LOGIN_MAX_FAILS_PER_PHONE,
  LOGIN_WINDOW_MS,
  LoginThrottle,
  networkOf,
} from "./login-throttle";

const PHONE = "+905551112233";

describe("networkOf", () => {
  it("groups IPv4 by /24, also when mapped into IPv6", () => {
    expect(networkOf("66.249.88.160")).toBe("66.249.88");
    expect(networkOf("::ffff:66.249.88.161")).toBe("66.249.88");
    expect(networkOf("66.249.84.160")).not.toBe(networkOf("66.249.88.160"));
  });

  it("groups IPv6 by /64, whatever the notation", () => {
    expect(networkOf("2a02:ff0:2510:4e65:885:4c17:3c64:19ad")).toBe("2a02:ff0:2510:4e65");
    expect(networkOf("2A02:0ff0:2510:4e65::1")).toBe("2a02:ff0:2510:4e65");
    expect(networkOf("2001:db8::1")).toBe("2001:db8:0:0");
    expect(networkOf("::1")).toBe("0:0:0:0");
  });

  it("keeps a value that is not an IP", () => {
    expect(networkOf("unknown")).toBe("unknown");
  });
});

describe("LoginThrottle", () => {
  let throttle: LoginThrottle;
  const fail = (times: number, ip: string, now = 0) => {
    for (let i = 0; i < times; i++) throttle.recordFailure(PHONE, ip, now);
  };

  beforeEach(() => {
    throttle = new LoginThrottle();
  });

  it("blocks the network that failed, not the owner elsewhere", () => {
    fail(LOGIN_MAX_FAILS_PER_NETWORK - 1, "66.249.88.160");
    expect(throttle.isBlocked(PHONE, "66.249.88.160", 0)).toBe(false);
    fail(1, "66.249.88.161");
    expect(throttle.isBlocked(PHONE, "66.249.88.162", 0)).toBe(true);
    expect(throttle.isBlocked(PHONE, "188.119.44.246", 0)).toBe(false);
    expect(throttle.isBlocked("+905559998877", "66.249.88.160", 0)).toBe(false);
  });

  it("blocks the phone everywhere once the total cap is reached", () => {
    for (let i = 0; i < LOGIN_MAX_FAILS_PER_PHONE; i++) fail(1, `10.0.${i}.1`);
    expect(throttle.isBlocked(PHONE, "188.119.44.246", 0)).toBe(true);
  });

  it("a success clears its own network but not the phone total", () => {
    fail(5, "188.119.44.246");
    for (let i = 0; i < LOGIN_MAX_FAILS_PER_PHONE - 6; i++) fail(1, `10.0.${i}.1`);
    throttle.recordSuccess(PHONE, "188.119.44.246");
    fail(1, "188.119.44.246");
    expect(throttle.isBlocked(PHONE, "188.119.44.246", 0)).toBe(true);
  });

  it("resetPhone clears every counter of that phone only", () => {
    fail(LOGIN_MAX_FAILS_PER_PHONE, "66.249.88.160");
    throttle.recordFailure("+905559998877", "66.249.88.160", 0);
    throttle.resetPhone(PHONE);
    expect(throttle.isBlocked(PHONE, "66.249.88.160", 0)).toBe(false);
    expect(throttle.size).toBe(2);
  });

  it("opens again after the window and sweeps old entries", () => {
    fail(LOGIN_MAX_FAILS_PER_NETWORK, "66.249.88.160");
    expect(throttle.isBlocked(PHONE, "66.249.88.160", LOGIN_WINDOW_MS)).toBe(true);
    expect(throttle.isBlocked(PHONE, "66.249.88.160", LOGIN_WINDOW_MS + 1)).toBe(false);
    throttle.sweep(LOGIN_WINDOW_MS);
    expect(throttle.size).toBe(2);
    throttle.sweep(LOGIN_WINDOW_MS + 1);
    expect(throttle.size).toBe(0);
  });
});
