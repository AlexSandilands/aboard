import { describe, expect, it, vi } from "vitest";
import {
  ClientRefused,
  checkMetadataUrl,
  createClientMetadataReader,
  getDocument,
  isPublicAddress,
  readDocument,
  redirectMatches,
  redirectUriAllowed,
  type GetDocument,
} from "./clientMetadata.ts";

const ID = "https://app.example.com/oauth/client.json";
const doc = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ client_id: ID, client_name: "Example", redirect_uris: ["https://app.example.com/cb"], ...fields });

describe("which addresses a document is fetched from", () => {
  it("only the public internet", () => {
    for (const address of ["8.8.8.8", "2606:4700::1111", "[2a00:1450::1]"]) expect(isPublicAddress(address)).toBe(true);
    expect(
      [
        "127.0.0.1",
        "10.1.2.3",
        "172.20.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "100.100.1.1",
        "0.0.0.0",
        "224.0.0.1",
        "::1",
        "::",
        "fe80::1",
        "fd00::1",
        "::ffff:127.0.0.1",
        "64:ff9b::7f00:1",
        // The forms a URL writes an address carrying an IPv4 one in, which reach it all the same.
        "::ffff:7f00:1",
        "[::ffff:7f00:1]",
        "::7f00:1",
        "::ffff:a9fe:a9fe",
        "::ffff:0:a00:1",
        "0:0:0:0:0:ffff:c0a8:101",
        "::ffff:8.8.8.8",
        "2002:7f00:1::",
        "2001:0:4136::",
        "fe80::1%eth0",
        "fec0::1",
        "not an address",
      ].filter((address) => isPublicAddress(address)),
    ).toEqual([]);
  });

  it("refuses an id that isn't a plain https address with a path", () => {
    expect(checkMetadataUrl(ID).href).toBe(ID);
    for (const id of [
      "http://app.example.com/client.json",
      "https://app.example.com/",
      "https://app.example.com/a/../client.json",
      "https://user@app.example.com/client.json",
      "https://app.example.com/client.json#x",
      "https://127.0.0.1/client.json",
      "https://[::1]/client.json",
      "https://[::ffff:7f00:1]/client.json",
      "https://[::7f00:1]/client.json",
      "https://[::ffff:a9fe:a9fe]/client.json",
      "https://APP.example.com/client.json",
    ]) {
      expect(() => checkMetadataUrl(id)).toThrow(ClientRefused);
    }
  });

  it("refuses a name that resolves to this computer, before connecting", async () => {
    await expect(getDocument(new URL("https://localhost/client.json"))).rejects.toThrow("private network");
  });
});

describe("reading a document", () => {
  it("takes the name, cut short and on one line, and the callbacks", () => {
    expect(readDocument(ID, doc({ client_name: "  Ex‮am\nple  " }))).toEqual({
      clientId: ID,
      name: "Ex am ple",
      redirectUris: ["https://app.example.com/cb"],
    });
    expect(readDocument(ID, doc({ client_name: undefined })).name).toBe("app.example.com");
  });

  it("refuses one for another id, with a secret, or with a callback that can't be used", () => {
    expect(() => readDocument(ID, doc({ client_id: "https://other.example.com/c.json" }))).toThrow("another client_id");
    expect(() => readDocument(ID, doc({ token_endpoint_auth_method: "client_secret_post" }))).toThrow("only none");
    expect(() => readDocument(ID, doc({ redirect_uris: ["javascript:alert(1)"] }))).toThrow("redirect_uri");
    expect(() => readDocument(ID, doc({ redirect_uris: [] }))).toThrow(ClientRefused);
    expect(() => readDocument(ID, "<html>")).toThrow("isn't JSON");
  });

  it("keeps a document a few minutes, and fetches one address once at a time", async () => {
    let now = 0;
    const get = vi.fn<GetDocument>(() => Promise.resolve(doc()));
    const read = createClientMetadataReader(get, () => now);
    await Promise.all([read(ID), read(ID)]);
    expect(get).toHaveBeenCalledTimes(1);
    now += 10 * 60 * 1000;
    await read(ID);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("doesn't keep a failure", async () => {
    const get = vi.fn<GetDocument>().mockRejectedValueOnce(new Error("down")).mockResolvedValue(doc());
    const read = createClientMetadataReader(get);
    await expect(read(ID)).rejects.toThrow("down");
    await expect(read(ID)).resolves.toMatchObject({ name: "Example" });
  });
});

describe("callbacks", () => {
  it("allows https, loopback http and an app's own scheme", () => {
    expect(
      [
        "https://claude.ai/api/mcp/auth_callback",
        "http://127.0.0.1:3000/cb",
        "http://localhost/cb",
        "cursor://anysphere/cb",
      ].filter((uri) => !redirectUriAllowed(uri)),
    ).toEqual([]);
    expect(
      [
        "http://example.com/cb",
        "javascript:alert(1)",
        "data:text/html,x",
        "file:///etc/passwd",
        "https://x.example/cb#f",
        "nope",
      ].filter((uri) => redirectUriAllowed(uri)),
    ).toEqual([]);
  });

  it("matches exactly, but for a loopback port", () => {
    const registered = ["https://app.example.com/cb", "http://127.0.0.1/cb"];
    expect(redirectMatches(registered, "https://app.example.com/cb")).toBe(true);
    expect(redirectMatches(registered, "https://app.example.com/cb/")).toBe(false);
    expect(redirectMatches(registered, "https://app.example.com:444/cb")).toBe(false);
    expect(redirectMatches(registered, "http://127.0.0.1:51234/cb")).toBe(true);
    expect(redirectMatches(registered, "http://127.0.0.1:51234/other")).toBe(false);
    expect(redirectMatches(registered, "http://localhost:51234/cb")).toBe(false);
  });
});
