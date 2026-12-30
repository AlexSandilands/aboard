import { describe, expect, it } from "vitest";
import { splitWebAddresses, webAddressesIn } from "./webAddresses.ts";

describe("splitWebAddresses", () => {
  it.each([
    ["Pick one: https://example.com/a.", "https://example.com/a"],
    ["Is it https://example.com/a?", "https://example.com/a"],
    ["See https://example.com/a?v=2&x=1#b, then answer", "https://example.com/a?v=2&x=1#b"],
    ["(at https://example.com/a).", "https://example.com/a"],
    ["[Mockup](https://example.com/a) is ready", "https://example.com/a"],
    ["**https://example.com/a**", "https://example.com/a"],
    ["<https://example.com/a>", "https://example.com/a"],
    ["https://example.com/Foo_(bar)", "https://example.com/Foo_(bar)"],
    ["(https://example.com/Foo_(bar))", "https://example.com/Foo_(bar)"],
    ["HTTP://localhost:5173/", "HTTP://localhost:5173/"],
    ["Open \u201chttps://example.com/a\u201d.", "https://example.com/a"],
    ["\u2018https://example.com/a\u2019", "https://example.com/a"],
    ["\u00abhttps://example.com/a\u00bb", "https://example.com/a"],
    ["https://example.com/a\u2014three tabs", "https://example.com/a"],
    ["https://example.com/a-b\u2013see it", "https://example.com/a-b"],
    ["{https://example.com/a}", "https://example.com/a"],
    ["\uff08https://example.com/a\uff09\u3002", "https://example.com/a"],
    ["https://example.com/a,b;c", "https://example.com/a,b;c"],
    ["https://example.com/?to=https://example.org/b", "https://example.com/?to=https://example.org/b"],
    ["https://example.com/a\u202egro.live", "https://example.com/a"],
  ])("finds the address in %j", (text, address) => {
    expect(webAddressesIn(text)).toEqual([address]);
  });

  it.each([",", ";"])("splits addresses with only %j between them", (mark) => {
    expect(webAddressesIn(`https://a.example/1${mark}https://b.example/2`)).toEqual([
      "https://a.example/1",
      "https://b.example/2",
    ]);
  });

  it("keeps the text around several addresses", () => {
    const text = "A: https://a.example/1,\nB: https://b.example/2. Which?";
    const parts = splitWebAddresses(text);
    expect(parts).toEqual([
      { text: "A: ", address: false },
      { text: "https://a.example/1", address: true },
      { text: ",\nB: ", address: false },
      { text: "https://b.example/2", address: true },
      { text: ". Which?", address: false },
    ]);
    expect(parts.map((p) => p.text).join("")).toBe(text);
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,<b>x</b>",
    "file:///etc/passwd",
    "ftp://example.com/a",
    "t3code://threads/a/b",
    "xhttps://example.com",
    "example.com/a",
    "https://",
    "https://.",
    "",
  ])("leaves %j as text", (text) => {
    expect(splitWebAddresses(text)).toEqual(text ? [{ text, address: false }] : []);
  });
});
