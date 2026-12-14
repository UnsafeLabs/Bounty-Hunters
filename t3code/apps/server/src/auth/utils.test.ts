import { describe, expect, it } from "vitest";

import { deriveAuthClientMetadata, inferDeviceName } from "./utils.ts";

describe("deriveAuthClientMetadata", () => {
  it("labels Electron user agents as Electron instead of Chrome", () => {
    const metadata = deriveAuthClientMetadata({
      request: {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) t3code/0.0.15 Chrome/136.0.7103.93 Electron/36.3.2 Safari/537.36",
        },
        source: {
          remoteAddress: "::ffff:127.0.0.1",
        },
      } as never,
    });

    expect(metadata).toMatchObject({
      browser: "Electron",
      deviceType: "desktop",
      deviceName: "Electron on macOS",
      ipAddress: "127.0.0.1",
      os: "macOS",
    });
  });

  it("parses a readable device name from browser user agents", () => {
    expect(
      inferDeviceName(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      ),
    ).toBe("Chrome on Windows");
    expect(
      inferDeviceName(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari on iOS");
    expect(
      inferDeviceName("Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0"),
    ).toBe("Firefox on Linux");
  });

  it("falls back to the operating system when no browser can be inferred", () => {
    expect(inferDeviceName("SomeUnknownClient/1.0 (Macintosh)")).toBe("macOS");
  });

  it("returns no device name when the user agent carries no recognizable signals", () => {
    expect(inferDeviceName("curl/8.7.1")).toBeUndefined();
    expect(inferDeviceName(undefined)).toBeUndefined();
  });
});
