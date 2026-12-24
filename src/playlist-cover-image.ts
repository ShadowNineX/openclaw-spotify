import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const MAX_SPOTIFY_COVER_IMAGE_BODY_BYTES = 256 * 1024;
const MAX_INPUT_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const MAX_CONCURRENT_IMAGE_DOWNLOADS = 2;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;
const IMAGE_DOWNLOAD_IDLE_TIMEOUT_MS = 15_000;
const DEFAULT_COVER_SIZE = 640;
const DEFAULT_JPEG_QUALITY = 82;
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;

export type PlaylistCoverImageInput = {
  imageBase64?: string;
  imageDataUrl?: string;
  imageUrl?: string;
  processImage?: boolean;
  quality?: number;
  size?: number;
};

export type PreparedPlaylistCoverImage = {
  byteLength: number;
  jpegBase64: string;
  processed: boolean;
  source: "base64" | "data-url" | "url";
};

type ResolvedPlaylistCoverImageInput = {
  bytes: Uint8Array;
  source: PreparedPlaylistCoverImage["source"];
};

export async function preparePlaylistCoverImage(
  input: PlaylistCoverImageInput,
  fetchImplementation: typeof fetch = fetch,
): Promise<PreparedPlaylistCoverImage> {
  const resolvedInput = await resolvePlaylistCoverImageInput(
    input,
    fetchImplementation,
  );
  const processImage = input.processImage !== false;

  if (!processImage) {
    assertJpeg(resolvedInput.bytes);
    const jpegBase64 = encodeBase64(resolvedInput.bytes);
    assertSpotifyCoverImageBodySize(jpegBase64);

    return {
      byteLength: measureBodyBytes(jpegBase64),
      jpegBase64,
      processed: false,
      source: resolvedInput.source,
    };
  }

  return {
    ...(await processPlaylistCoverImage(resolvedInput.bytes, {
      quality: input.quality,
      size: input.size,
    })),
    processed: true,
    source: resolvedInput.source,
  };
}

async function resolvePlaylistCoverImageInput(
  input: PlaylistCoverImageInput,
  fetchImplementation: typeof fetch,
): Promise<ResolvedPlaylistCoverImageInput> {
  const sources = [
    input.imageBase64 ? "imageBase64" : undefined,
    input.imageDataUrl ? "imageDataUrl" : undefined,
    input.imageUrl ? "imageUrl" : undefined,
  ].filter(Boolean);

  if (sources.length !== 1) {
    throw new Error(
      "Provide exactly one playlist cover image source: imageUrl, imageDataUrl, or imageBase64.",
    );
  }

  if (input.imageUrl) {
    return {
      bytes: await fetchImageBytes(input.imageUrl, fetchImplementation),
      source: "url",
    };
  }

  if (input.imageDataUrl) {
    return {
      bytes: decodeDataUrl(input.imageDataUrl),
      source: "data-url",
    };
  }

  return {
    bytes: decodeBase64(input.imageBase64 ?? ""),
    source: "base64",
  };
}

async function fetchImageBytes(
  imageUrl: string,
  fetchImplementation: typeof fetch,
): Promise<Uint8Array> {
  return withImageDownloadSlot(async () => {
    let url = new URL(imageUrl);
    await assertPublicImageUrl(url);

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      IMAGE_DOWNLOAD_TIMEOUT_MS,
    );

    try {
      for (let redirects = 0; ; redirects += 1) {
        const response = await fetchImplementation(url, {
          redirect: "manual",
          signal: controller.signal,
        });

        if (isRedirectStatus(response.status)) {
          if (redirects >= MAX_REDIRECTS) {
            throw new Error("Playlist cover image URL redirected too many times.");
          }

          const location = response.headers.get("location");

          if (!location) {
            throw new Error(
              "Playlist cover image URL returned a redirect without a location.",
            );
          }

          await response.body?.cancel().catch(() => undefined);
          url = new URL(location, url);
          await assertPublicImageUrl(url);
          continue;
        }

        if (!response.ok) {
          throw new Error(
            `Failed to fetch playlist cover image: HTTP ${response.status}.`,
          );
        }

        return await readImageResponseBytes(response, controller);
      }
    } finally {
      clearTimeout(timeout);
    }
  });
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

async function assertPublicImageUrl(url: URL): Promise<void> {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Playlist cover imageUrl must use HTTP or HTTPS.");
  }

  if (url.username || url.password) {
    throw new Error("Playlist cover imageUrl must not include credentials.");
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(host);

  if (literalFamily !== 0) {
    if (!isPublicIpAddress(host, literalFamily)) {
      throw new Error(
        "Playlist cover imageUrl must resolve to a public internet address.",
      );
    }

    return;
  }

  const addresses = await lookup(host, { all: true, verbatim: true }).catch(() => {
    throw new Error("Could not resolve playlist cover imageUrl host.");
  });

  if (
    addresses.length === 0 ||
    addresses.some((entry) => !isPublicIpAddress(entry.address, entry.family))
  ) {
    throw new Error(
      "Playlist cover imageUrl must resolve to a public internet address.",
    );
  }
}

function isPublicIpAddress(address: string, family: number): boolean {
  if (family === 4) return isPublicIPv4(address);
  if (family === 6) return isPublicIPv6(address);
  return false;
}

function isPublicIPv4(address: string): boolean {
  const octets = parseIPv4(address);

  if (!octets) return false;

  const [a, b, c] = octets;

  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;

  return true;
}

function parseIPv4(address: string): [number, number, number, number] | null {
  const parts = address.split(".");

  if (parts.length !== 4) return null;

  const octets: number[] = [];

  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }

  return octets as [number, number, number, number];
}

function isPublicIPv6(address: string): boolean {
  const groups = parseIPv6(address);

  if (!groups) return false;

  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return false;
  }

  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPublicIPv4(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  }

  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPublicIPv4(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  }

  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return false;
  if (g0 === 0x2001 && g1 === 0xdb8) return false;
  if (g0 === 0x2002) return false;
  if ((g0 & 0xfe00) === 0xfc00) return false;
  if ((g0 & 0xffc0) === 0xfe80) return false;
  if ((g0 & 0xffc0) === 0xfec0) return false;
  if ((g0 & 0xff00) === 0xff00) return false;

  return true;
}

function parseIPv6(address: string): number[] | null {
  let input = address.toLowerCase();
  const zoneIndex = input.indexOf("%");

  if (zoneIndex !== -1) input = input.slice(0, zoneIndex);
  if (!input.includes(":")) return null;

  const doubleColon = input.indexOf("::");

  if (doubleColon !== -1 && input.indexOf("::", doubleColon + 2) !== -1) {
    return null;
  }

  const parseGroups = (
    value: string,
    allowIPv4Tail: boolean,
  ): number[] | null => {
    if (!value) return [];

    const rawGroups = value.split(":");
    const groups: number[] = [];

    for (let index = 0; index < rawGroups.length; index += 1) {
      const raw = rawGroups[index]!;

      if (raw.includes(".")) {
        if (!allowIPv4Tail || index !== rawGroups.length - 1) return null;
        const ipv4 = parseIPv4(raw);
        if (!ipv4) return null;
        groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
        continue;
      }

      if (!/^[0-9a-f]{1,4}$/.test(raw)) return null;
      groups.push(parseInt(raw, 16));
    }

    return groups;
  };

  if (doubleColon === -1) {
    const groups = parseGroups(input, true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(input.slice(0, doubleColon), false);
  const right = parseGroups(input.slice(doubleColon + 2), true);

  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);

  if (missing < 1) return null;

  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

async function readImageResponseBytes(
  response: Response,
  controller: AbortController,
): Promise<Uint8Array> {
  const contentLength = response.headers.get("content-length");

  if (contentLength !== null) {
    const declaredLength = Number(contentLength);

    if (
      Number.isFinite(declaredLength) &&
      declaredLength > MAX_INPUT_IMAGE_BYTES
    ) {
      throw new Error("Playlist cover image input is larger than 12 MB.");
    }
  }

  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());

    if (bytes.byteLength > MAX_INPUT_IMAGE_BYTES) {
      throw new Error("Playlist cover image input is larger than 12 MB.");
    }

    return bytes;
  }

  const reader = response.body.getReader() as unknown as ImageReader;
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await readChunkWithIdleTimeout(reader, controller);

      if (done) {
        break;
      }

      if (!value || value.byteLength === 0) {
        continue;
      }

      total += value.byteLength;

      if (total > MAX_INPUT_IMAGE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Playlist cover image input is larger than 12 MB.");
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return concatChunks(chunks, total);
}

type ImageReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
  releaseLock(): void;
};

async function readChunkWithIdleTimeout(
  reader: ImageReader,
  controller: AbortController,
): Promise<{ done: boolean; value?: Uint8Array }> {
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        idleTimer = setTimeout(() => {
          controller.abort();
          void reader.cancel().catch(() => undefined);
          reject(new Error("Playlist cover image download timed out."));
        }, IMAGE_DOWNLOAD_IDLE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
    }
  }
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return bytes;
}

let activeImageDownloads = 0;
const imageDownloadWaiters: Array<() => void> = [];

async function withImageDownloadSlot<T>(task: () => Promise<T>): Promise<T> {
  while (activeImageDownloads >= MAX_CONCURRENT_IMAGE_DOWNLOADS) {
    await new Promise<void>((resolve) => imageDownloadWaiters.push(resolve));
  }

  activeImageDownloads += 1;

  try {
    return await task();
  } finally {
    activeImageDownloads -= 1;
    imageDownloadWaiters.shift()?.();
  }
}

function decodeDataUrl(dataUrl: string): Uint8Array {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl.trim());

  if (!match) {
    throw new Error("Playlist cover imageDataUrl must be a valid data URL.");
  }

  if (match[2] !== ";base64") {
    throw new Error("Playlist cover imageDataUrl must be base64 encoded.");
  }

  return decodeBase64(match[3] ?? "");
}

function decodeBase64(value: string): Uint8Array {
  const normalized = stripBase64Whitespace(value);

  if (!normalized) {
    throw new Error("Playlist cover image base64 input is empty.");
  }

  return Uint8Array.from(Buffer.from(normalized, "base64"));
}

async function processPlaylistCoverImage(
  bytes: Uint8Array,
  options: {
    quality?: number;
    size?: number;
  },
): Promise<Omit<PreparedPlaylistCoverImage, "processed" | "source">> {
  const { default: sharp } = await import("sharp");
  const startingSize = clampInteger(
    options.size,
    64,
    1024,
    DEFAULT_COVER_SIZE,
  );
  const startingQuality = clampInteger(
    options.quality,
    1,
    100,
    DEFAULT_JPEG_QUALITY,
  );
  const sizes = uniqueNumbers([startingSize, 640, 512, 384, 256]);
  const qualities = uniqueNumbers([
    startingQuality,
    82,
    74,
    66,
    58,
    50,
    42,
    34,
  ]);

  for (const size of sizes) {
    for (const quality of qualities) {
      const jpeg = await sharp(bytes, {
        animated: false,
        limitInputPixels: 64_000_000,
      })
        .rotate()
        .resize(size, size, {
          fit: "cover",
        })
        .jpeg({
          mozjpeg: true,
          quality,
        })
        .toBuffer();
      const jpegBase64 = encodeBase64(jpeg);
      const byteLength = measureBodyBytes(jpegBase64);

      if (byteLength <= MAX_SPOTIFY_COVER_IMAGE_BODY_BYTES) {
        return {
          byteLength,
          jpegBase64,
        };
      }
    }
  }

  throw new Error(
    "Could not compress playlist cover image under Spotify's 256 KB upload limit.",
  );
}

function assertJpeg(bytes: Uint8Array): void {
  if (!JPEG_MAGIC.every((byte, index) => bytes[index] === byte)) {
    throw new Error(
      "Playlist cover image must be JPEG when processImage is false.",
    );
  }
}

function assertSpotifyCoverImageBodySize(jpegBase64: string): void {
  const byteLength = measureBodyBytes(jpegBase64);

  if (byteLength > MAX_SPOTIFY_COVER_IMAGE_BODY_BYTES) {
    throw new Error(
      `Spotify playlist cover image body must be 256 KB or smaller; got ${byteLength} bytes.`,
    );
  }
}

function clampInteger(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) {
    return fallback;
  }

  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Playlist cover image option must be ${min}-${max}.`);
  }

  return value;
}

function uniqueNumbers(values: readonly number[]): number[] {
  return [...new Set(values)];
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function stripBase64Whitespace(value: string): string {
  return value.replace(/\s+/g, "");
}

function measureBodyBytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
