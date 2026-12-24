import { describe, expect, it } from "vitest";

import {
  preparePlaylistCoverImage,
  type ImageDownloadRequest,
  type ImageDownloadResponse,
} from "../src/playlist-cover-image";

const ONE_PIXEL_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAH/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAEFAqf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/ASP/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/ASP/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAY/Aqf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/IX//2gAMAwEAAgADAAAAEP/EFBQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQMBAT8QH//EFBQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQIBAT8QH//EFBABAQAAAAAAAAAAAAAAAAAAARD/2gAIAQEAAT8QH//Z";

function makeResponse(
  status: number,
  body?: Uint8Array,
  headers: Record<string, string> = {},
): ImageDownloadResponse {
  return {
    status,
    headers,
    body: body
      ? {
          async *[Symbol.asyncIterator]() {
            yield body;
          },
        }
      : undefined,
    destroy: () => undefined,
  };
}

function makeStreamingResponse(
  status: number,
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
): ImageDownloadResponse {
  return {
    status,
    headers,
    body: {
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) {
          yield chunk;
        }
      },
    },
    destroy: () => undefined,
  };
}

describe("playlist cover image preparation", () => {
  it("passes through raw JPEG base64 when processing is disabled", async () => {
    await expect(
      preparePlaylistCoverImage({
        imageBase64: ONE_PIXEL_JPEG_BASE64,
        processImage: false,
      }),
    ).resolves.toMatchObject({
      jpegBase64: ONE_PIXEL_JPEG_BASE64,
      processed: false,
      source: "base64",
    });
  });

  it("requires exactly one image source", async () => {
    await expect(preparePlaylistCoverImage({})).rejects.toThrow(
      "Provide exactly one playlist cover image source",
    );

    await expect(
      preparePlaylistCoverImage({
        imageBase64: ONE_PIXEL_JPEG_BASE64,
        imageUrl: "https://example.com/cover.jpg",
      }),
    ).rejects.toThrow("Provide exactly one playlist cover image source");
  });

  it("rejects non-JPEG base64 when processing is disabled", async () => {
    await expect(
      preparePlaylistCoverImage({
        imageBase64: Buffer.from("not a jpeg").toString("base64"),
        processImage: false,
      }),
    ).rejects.toThrow("must be JPEG");
  });

  it("rejects internal or non-HTTP cover image URLs before fetching", async () => {
    const calls: string[] = [];
    const request: ImageDownloadRequest = async (url) => {
      calls.push(url.toString());
      return makeResponse(500);
    };

    for (const imageUrl of [
      "http://127.0.0.1/cover.jpg",
      "http://[::1]/cover.jpg",
      "http://10.0.0.5/cover.jpg",
      "http://169.254.169.254/latest/meta-data",
      "http://[fc00::1]/cover.jpg",
      "http://[fe80::1]/cover.jpg",
    ]) {
      await expect(
        preparePlaylistCoverImage({ imageUrl, processImage: false }, { request }),
      ).rejects.toThrow("public internet address");
    }

    expect(calls).toEqual([]);
  });

  it("rejects cover image URLs with credentials or bad schemes", async () => {
    const request: ImageDownloadRequest = async () => makeResponse(500);

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "file:///etc/passwd", processImage: false },
        { request },
      ),
    ).rejects.toThrow("must use HTTP or HTTPS");

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://user:pass@i.scdn.co/image/cover", processImage: false },
        { request },
      ),
    ).rejects.toThrow("must not include credentials");
  });

  it("pins the validated DNS address while keeping the original hostname", async () => {
    const jpeg = Buffer.from(ONE_PIXEL_JPEG_BASE64, "base64");
    let seenHostname: string | undefined;
    let seenAddress: string | undefined;
    let seenFamily: number | undefined;
    let seenSignal: AbortSignal | undefined;
    let resolveCalls = 0;

    const request: ImageDownloadRequest = async (url, target) => {
      seenHostname = url.hostname;
      seenAddress = target.address;
      seenFamily = target.family;
      seenSignal = target.signal;
      return makeResponse(200, jpeg);
    };

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://images.example.com/cover.jpg", processImage: false },
        {
          request,
          resolveHost: async () => {
            resolveCalls += 1;
            if (resolveCalls === 1) {
              return [{ address: "93.184.216.34", family: 4 }];
            }
            // A second lookup would return an internal address; the pinned
            // connection must never trigger another lookup.
            return [{ address: "10.0.0.5", family: 4 }];
          },
        },
      ),
    ).resolves.toMatchObject({ source: "url", processed: false });

    expect(seenHostname).toBe("images.example.com");
    expect(seenAddress).toBe("93.184.216.34");
    expect(seenFamily).toBe(4);
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(resolveCalls).toBe(1);
  });

  it("rejects a hostname when any resolved address is non-public", async () => {
    const request: ImageDownloadRequest = async () => makeResponse(200);

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://rebind.example.com/cover.jpg", processImage: false },
        {
          request,
          resolveHost: async () => [
            { address: "93.184.216.34", family: 4 },
            { address: "127.0.0.1", family: 4 },
          ],
        },
      ),
    ).rejects.toThrow("public internet address");
  });

  it("blocks redirects to internal hosts", async () => {
    const calls: string[] = [];
    const request: ImageDownloadRequest = async (url) => {
      calls.push(url.toString());
      return makeResponse(302, undefined, {
        location: "http://169.254.169.254/latest/meta-data",
      });
    };

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://93.184.216.34/image/cover", processImage: false },
        { request },
      ),
    ).rejects.toThrow("public internet address");

    expect(calls).toHaveLength(1);
  });

  it("follows redirects between public hosts and pins each hop", async () => {
    const jpeg = Buffer.from(ONE_PIXEL_JPEG_BASE64, "base64");
    const calls: string[] = [];
    const addresses: string[] = [];
    const request: ImageDownloadRequest = async (url, target) => {
      calls.push(url.toString());
      addresses.push(target.address);
      if (calls.length === 1) {
        return makeResponse(302, undefined, {
          location: "https://cdn.example.net/cover.jpg",
        });
      }
      return makeResponse(200, jpeg);
    };

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://images.example.com/cover.jpg", processImage: false },
        {
          request,
          resolveHost: async (hostname) =>
            hostname === "images.example.com"
              ? [{ address: "93.184.216.34", family: 4 }]
              : [{ address: "1.1.1.1", family: 4 }],
        },
      ),
    ).resolves.toMatchObject({ source: "url" });

    expect(calls).toHaveLength(2);
    expect(addresses).toEqual(["93.184.216.34", "1.1.1.1"]);
  });

  it("rejects oversized streamed responses without Content-Length", async () => {
    const request: ImageDownloadRequest = async () =>
      makeStreamingResponse(200, [new Uint8Array(13 * 1024 * 1024)]);

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://93.184.216.34/image/huge", processImage: false },
        { request },
      ),
    ).rejects.toThrow("larger than 12 MB");
  });

  it("rejects responses that declare an oversized Content-Length", async () => {
    let destroyed = false;
    const request: ImageDownloadRequest = async () => ({
      status: 200,
      headers: { "content-length": String(13 * 1024 * 1024) },
      body: undefined,
      destroy: () => {
        destroyed = true;
      },
    });

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://93.184.216.34/image/huge", processImage: false },
        { request },
      ),
    ).rejects.toThrow("larger than 12 MB");

    expect(destroyed).toBe(true);
  });
});
