import { describe, expect, it } from "vite-plus/test";

import { isLanOrLoopbackHost, isPublicFaviconHost } from "./hostClassification.ts";

describe("isPublicFaviconHost", () => {
  it("treats public hosts as public", () => {
    for (const host of [
      "github.com",
      "www.google.com",
      "t3.chat",
      "sub.domain.example.co.uk",
      "8.8.8.8",
      "1.1.1.1",
      "100.200.1.1",
      "172.32.0.1",
      "192.167.1.1",
      "11.0.0.1",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(true);
    }
  });

  it("detects private IPv4 ranges", () => {
    for (const host of [
      "0.0.0.0",
      "10.0.0.1",
      "10.255.255.255",
      "127.0.0.1",
      "192.168.1.10",
      "172.16.0.1",
      "172.31.255.255",
      "169.254.1.1",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
  });

  it("detects the Tailscale 100.64.0.0/10 range", () => {
    for (const host of ["100.64.0.1", "100.100.100.100", "100.126.17.15", "100.127.255.255"]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
    expect(isPublicFaviconHost("100.63.255.255")).toBe(true);
    expect(isPublicFaviconHost("100.128.0.1")).toBe(true);
  });

  it("detects private host names and suffixes", () => {
    for (const host of [
      "localhost",
      "air",
      "printer.local",
      "localhost.localdomain",
      "api.internal",
      "router.home.arpa",
      "home.arpa",
      "box.tailnet.ts.net",
      "AIR.TAILE8BEA7.TS.NET",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
  });
});

describe("isLanOrLoopbackHost", () => {
  it("accepts this machine and the local network", () => {
    for (const host of [
      "localhost",
      "LOCALHOST.",
      "api.localhost",
      "127.0.0.1",
      "127.8.9.10",
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "192.168.255.254",
      "169.254.10.20",
      "::1",
      "[::1]",
      "::ffff:127.0.0.1",
      "::ffff:192.168.1.5",
      "fd12:3456::1",
      "fc00::1",
      "fd7a:115c:a1e0::1",
      "fe80::1",
      "[fe80::abcd]",
      "inkling-box.local",
      "printer.local.",
      "inkling",
      "studio-mac",
    ]) {
      expect(isLanOrLoopbackHost(host), host).toBe(true);
    }
  });

  it("rejects public hosts and ranges outside the list", () => {
    for (const host of [
      "",
      "api.anthropic.com",
      "go.fire.ad",
      "8.8.8.8",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.1.1",
      "11.0.0.1",
      "169.253.1.1",
      "100.64.0.1",
      "box.tailnet.ts.net",
      "198.18.0.1",
      "router.home.arpa",
      "0.0.0.0",
      "2001:4860:4860::8888",
      "::ffff:8.8.8.8",
      "fec0::1",
      "local.example.com",
      "134744072",
      "0x8080808",
    ]) {
      expect(isLanOrLoopbackHost(host), host).toBe(false);
    }
  });
});
