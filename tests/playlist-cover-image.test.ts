import { describe, expect, it } from "vitest";

import { preparePlaylistCoverImage } from "../src/playlist-cover-image";

const ONE_PIXEL_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAH/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAEFAqf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/ASP/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/ASP/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAY/Aqf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/IX//2gAMAwEAAgADAAAAEP/EFBQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQMBAT8QH//EFBQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQIBAT8QH//EFBABAQAAAAAAAAAAAAAAAAAAARD/2gAIAQEAAT8QH//Z";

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

  it("rejects non-Spotify and internal cover image URLs before fetching", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(null, { status: 500 });
    }) as unknown as typeof fetch;

    for (const imageUrl of [
      "https://example.com/cover.jpg",
      "http://127.0.0.1/cover.jpg",
      "http://[::1]/cover.jpg",
      "http://169.254.169.254/latest/meta-data",
    ]) {
      await expect(
        preparePlaylistCoverImage({ imageUrl, processImage: false }, fetchImpl),
      ).rejects.toThrow("Spotify image domain");
    }

    expect(calls).toEqual([]);
  });

  it("rejects cover image URLs with credentials, bad schemes, or ports", async () => {
    const fetchImpl = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "file:///etc/passwd", processImage: false },
        fetchImpl,
      ),
    ).rejects.toThrow("must use HTTP or HTTPS");

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://user:pass@i.scdn.co/image/cover", processImage: false },
        fetchImpl,
      ),
    ).rejects.toThrow("must not include credentials");

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://i.scdn.co:8443/image/cover", processImage: false },
        fetchImpl,
      ),
    ).rejects.toThrow("standard HTTP(S) port");
  });

  it("fetches Spotify-hosted cover images with manual redirects and a signal", async () => {
    const jpeg = Buffer.from(ONE_PIXEL_JPEG_BASE64, "base64");
    let seenInit: RequestInit | undefined;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenInit = init;
      return new Response(jpeg, { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://i.scdn.co/image/cover", processImage: false },
        fetchImpl,
      ),
    ).resolves.toMatchObject({ source: "url", processed: false });

    expect(seenInit?.redirect).toBe("manual");
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
  });

  it("blocks redirects from Spotify image hosts to internal hosts", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data" },
      });
    }) as unknown as typeof fetch;

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://i.scdn.co/image/cover", processImage: false },
        fetchImpl,
      ),
    ).rejects.toThrow("Spotify image domain");

    expect(calls).toHaveLength(1);
  });

  it("follows redirects between trusted Spotify image hosts", async () => {
    const jpeg = Buffer.from(ONE_PIXEL_JPEG_BASE64, "base64");
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      calls.push(String(input));
      if (calls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://mosaic.scdn.co/cover.jpg" },
        });
      }
      return new Response(jpeg, { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://i.scdn.co/image/cover", processImage: false },
        fetchImpl,
      ),
    ).resolves.toMatchObject({ source: "url" });

    expect(calls).toHaveLength(2);
  });

  it("rejects oversized streamed responses without Content-Length", async () => {
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(13 * 1024 * 1024));
            controller.close();
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    await expect(
      preparePlaylistCoverImage(
        { imageUrl: "https://i.scdn.co/image/huge", processImage: false },
        fetchImpl,
      ),
    ).rejects.toThrow("larger than 12 MB");
  });
});
