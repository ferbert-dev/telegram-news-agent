import assert from "node:assert/strict";
import test from "node:test";

import * as legacy from "../../src/feed.js";
import { assertPublicIpAddress as legacyAssertPublicIpAddress } from "../../src/safe-fetch.js";
import * as typed from "../../src/research/public-url.js";

/** The value a call returns, or the error it throws, in a form that can be compared. */
function outcome(run: () => unknown): unknown {
  try {
    const value = run();
    return { value: value instanceof URL ? value.href : value };
  } catch (error) {
    return { name: (error as Error).name, message: (error as Error).message };
  }
}

const addresses = [
  // The first, last and neighbouring addresses of the blocked IPv4 ranges.
  "0.0.0.0", "0.255.255.255", "1.0.0.0", "9.255.255.255", "10.0.0.0", "10.255.255.255", "11.0.0.0",
  "100.63.255.255", "100.64.0.0", "100.127.255.255", "100.128.0.0", "126.255.255.255", "127.0.0.0", "127.0.0.1",
  "127.255.255.255", "128.0.0.0",
  "169.253.255.255", "169.254.0.0", "169.254.169.254", "169.254.255.255", "169.255.0.0", "172.15.255.255", "172.16.0.0", "172.31.255.255", "172.32.0.0",
  "191.255.255.255", "192.0.0.0", "192.0.0.255", "192.0.1.0", "192.0.2.0", "192.0.2.255", "192.0.3.0",
  "192.167.255.255", "192.168.0.0", "192.168.255.255", "192.169.0.0",
  "198.17.255.255", "198.18.0.0", "198.19.255.255", "198.20.0.0", "198.51.99.255", "198.51.100.0", "198.51.100.255", "198.51.101.0",
  "203.0.112.255", "203.0.113.0", "203.0.113.255", "203.0.114.0", "223.255.255.255", "224.0.0.0", "239.255.255.255", "240.0.0.0",
  "255.255.255.255", "93.184.216.34",
  "::", "::1", "::2", "::7f00:1", "::ffff:ffff", "::1:0:0", "::ffff:127.0.0.1", "::ffff:7f00:1", "::FFFF:127.0.0.1", "::FFFF:a00:1", "::ffff:8.8.8.8",
  "::ffff:808:808", "fbff::1", "fc00::1", "fdff:ffff::1", "fe00::1", "fe7f::1", "fe80::1", "febf::1", "fec0::1",
  "feff::1", "ff00::1", "ff02::1", "ffff::1", "2001:db7::1", "2001:db8::1", "2001:db8:ffff::1", "2001:db9::1", "2606:4700::1111",
  "", "not-an-ip", "999.1.1.1",
];

const urls = [
  "https://example.com/news?utm_source=rss&b=2&a=1#top",
  "https://example.com/x?UTM_Medium=email&Ref=a&SOURCE=b&fbclid=1&gclid=2&mc_cid=3&mc_eid=4&keep=5",
  "https://example.com/x?a=2&a=1&utm_a=1&utm_a=2&utmost=1",
  "https://example.com/?q=%D0%BC%D0%B8%D1%80+news&z=",
  "HTTPS://EXAMPLE.com:443/A/../b", "https://münchen.example/", "http://example.com:8080/",
  "/posts/research#results", "", "   ", "not a url",
  "file:///etc/passwd", "javascript:alert(1)", "ftp://example.com/a",
  "https://user@example.com/", "https://user:secret@example.com/", "https://:secret@example.com/",
  "http://localhost/", "http://LOCALHOST:3000/", "http://news.localhost/", "http://localhost./", "http://notlocalhost/",
  "http://2130706433/", "http://0x7f.1/", "http://0177.0.0.1/", "http://127.1/", "http://8.8.8.8/",
];

test("public address rules match the legacy module", () => {
  for (const address of addresses) {
    assert.deepEqual(
      outcome(() => typed.assertPublicIpAddress(address)),
      outcome(() => legacyAssertPublicIpAddress(address)),
      address,
    );
  }
  assert.throws(() => typed.assertPublicIpAddress("169.254.169.254"), /not allowed/);
  assert.throws(() => typed.assertPublicIpAddress("::ffff:7f00:1"), /not allowed/);
  assert.throws(() => typed.assertPublicIpAddress("::1"), /not allowed/);
  assert.doesNotThrow(() => typed.assertPublicIpAddress("93.184.216.34"));
});

test("public URL rules match the legacy module", () => {
  const hosts = addresses.map((address) => `http://${address.includes(":") ? `[${address}]` : address}/feed`);
  for (const value of [...urls, ...hosts]) {
    assert.deepEqual(
      outcome(() => typed.assertPublicHttpUrl(value)),
      outcome(() => legacy.assertPublicHttpUrl(value)),
      value,
    );
  }
  const url = new URL("https://example.com/feed");
  assert.equal(typed.assertPublicHttpUrl(url), url, "a URL object is returned as it is");
  assert.throws(() => typed.assertPublicHttpUrl("http://[::1]/feed"), /not allowed/);
});

test("canonical URLs and hashes match the legacy module", () => {
  for (const value of urls) {
    for (const base of [undefined, "https://example.org/feed.xml?utm_source=x"]) {
      assert.deepEqual(
        outcome(() => typed.canonicalizeUrl(value, base)),
        outcome(() => legacy.canonicalizeUrl(value, base)),
        `${value} against ${base}`,
      );
    }
    assert.equal(typed.hashText(value), legacy.hashText(value));
  }
  assert.equal(typed.canonicalizeUrl(urls[0]), "https://example.com/news?a=1&b=2");
  assert.equal(typed.hashText("Мир\nnews"), legacy.hashText("Мир\nnews"));
});
