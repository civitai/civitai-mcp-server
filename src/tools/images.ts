import { z } from 'zod';
import type { ToolModule } from '../server.js';
import { ok, type Services } from './helpers.js';
import { safeFetchUrl } from '../lib/safe-fetch.js';

/** Fallback hard cap on image payloads when config does not override it — 10 MiB. */
export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * Read a fetch Response body into a Buffer, aborting if it exceeds maxBytes.
 * Checks Content-Length first (cheap reject) but also counts streamed bytes
 * because Content-Length can lie or be absent.
 */
export async function readBodyCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = res.headers.get('content-length');
  if (declared && Number(declared) > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Image too large: Content-Length ${declared} exceeds ${maxBytes} bytes limit`);
  }

  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Image too large: stream exceeded ${maxBytes} bytes limit`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks);
}

export interface UploadedImage {
  uuid: string;
  width?: number;
  height?: number;
  contentType?: string;
}

/** The formats uploadImage accepts, named in its refusal. */
export const SUPPORTED_IMAGE_FORMATS = 'PNG, JPEG, GIF, WebP or AVIF';

/** AVIF is an ISO-BMFF file whose leading 'ftyp' box names the avif/avis brand. */
function isAvif(buf: Buffer): boolean {
  if (buf.length < 16 || buf.toString('ascii', 4, 8) !== 'ftyp') return false;
  const boxEnd = Math.min(buf.readUInt32BE(0), buf.length);
  const isAvifBrand = (at: number) => {
    const brand = buf.toString('ascii', at, at + 4);
    return brand === 'avif' || brand === 'avis';
  };
  if (isAvifBrand(8)) return true;
  // Compatible brands follow major_brand (8) and minor_version (12).
  for (let at = 16; at + 4 <= boxEnd; at += 4) if (isAvifBrand(at)) return true;
  return false;
}

/**
 * Detect PNG/JPEG/GIF/WebP/AVIF from the file signature and read dimensions
 * where the header carries them (best-effort, no deps). No contentType means
 * the bytes are not one of those formats.
 */
export function probeImageSize(buf: Buffer): { width?: number; height?: number; contentType?: string } {
  // PNG: \x89PNG\r\n\x1a\n then IHDR at offset 16 (width), 20 (height)
  if (buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), contentType: 'image/png' };
  }
  // GIF: 'GIF87a' or 'GIF89a' then LE width/height at offset 6/8
  const gifHeader = buf.toString('ascii', 0, 6);
  if (buf.length >= 10 && (gifHeader === 'GIF87a' || gifHeader === 'GIF89a')) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), contentType: 'image/gif' };
  }
  // JPEG: SOI marker followed by another marker, then scan SOF markers
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buf[offset + 1]!;
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        return {
          height: buf.readUInt16BE(offset + 5),
          width: buf.readUInt16BE(offset + 7),
          contentType: 'image/jpeg',
        };
      }
      const len = buf.readUInt16BE(offset + 2);
      offset += 2 + len;
    }
    return { contentType: 'image/jpeg' };
  }
  // WebP: 'RIFF'....'WEBP'
  if (buf.length >= 16 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { contentType: 'image/webp' };
  }
  if (isAvif(buf)) return { contentType: 'image/avif' };
  return {};
}

/**
 * Two-step image upload, chaining the presign + PUT. Returns the UUID that
 * Civitai expects in article covers / announcement images (NOT an http URL).
 *
 * Source can be a remote URL (fetched here) or raw base64 bytes. The bytes must
 * be a supported image format; the type is detected from them, so a caller's
 * `contentType` and the URL's Content-Type header are not used.
 */
export async function uploadImage(
  services: Services,
  source: { url?: string; data?: string; contentType?: string }
): Promise<UploadedImage> {
  services.auth.requireKey();
  const maxBytes = services.config.uploadMaxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const allowedHosts = services.config.uploadAllowedHosts;
  let bytes: Buffer;

  if (source.url) {
    // User-supplied URL: route through the SSRF-hardened fetcher (the in-cluster
    // server must not fetch internal/metadata endpoints) and cap the download.
    const res = await safeFetchUrl(source.url, {}, allowedHosts);
    if (!res.ok) throw new Error(`Failed to fetch image from URL: ${res.status} ${res.statusText}`);
    bytes = await readBodyCapped(res, maxBytes);
  } else if (source.data) {
    const cleaned = source.data.replace(/^data:[^;]+;base64,/, '');
    // Reject oversized base64 before allocating the Buffer. Base64 expands ~4/3,
    // so estimate decoded size from the cleaned string length first.
    const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
    if (estimatedBytes > maxBytes) {
      throw new Error(
        `Image too large: base64 decodes to ~${estimatedBytes} bytes, exceeds ${maxBytes} bytes limit`
      );
    }
    bytes = Buffer.from(cleaned, 'base64');
    if (bytes.length > maxBytes) {
      throw new Error(`Image too large: decoded ${bytes.length} bytes exceeds ${maxBytes} bytes limit`);
    }
  } else {
    throw new Error('uploadImage requires either url or data (base64)');
  }

  const probed = probeImageSize(bytes);
  const contentType = probed.contentType;
  if (!contentType) {
    const from = source.url ? ` (fetched from ${source.url})` : '';
    throw new Error(`Content is not a supported image (${SUPPORTED_IMAGE_FORMATS})${from}`);
  }

  // 1. Presign
  const presign = await services.rest.post<{ id: string; uploadURL: string }>('/image-upload', { contentType });
  if (!presign?.id || !presign?.uploadURL) {
    throw new Error('image-upload did not return id + uploadURL');
  }

  // 2. PUT bytes to the presigned URL (not the civitai host).
  const putRes = await fetch(presign.uploadURL, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body: bytes,
  });
  if (!putRes.ok) {
    const t = await putRes.text().catch(() => '');
    throw new Error(`Upload PUT failed: ${putRes.status} ${putRes.statusText} ${t.slice(0, 200)}`);
  }

  return { uuid: presign.id, width: probed.width, height: probed.height, contentType };
}

export const imageTools: ToolModule = (reg) => {
  reg(
    'upload_image',
    {
      title: 'Upload image',
      description:
        'Upload an image (PNG, JPEG, GIF, WebP or AVIF) to Civitai from a URL or base64 data. Content that is not one of those formats is refused. Returns the image UUID (and probed dimensions) needed to set article covers and announcement images. Chains the presign + PUT upload internally.',
      inputSchema: {
        url: z.string().url().optional().describe('Remote image URL to fetch and upload'),
        data: z.string().optional().describe('Base64-encoded image bytes (data: URI prefix is stripped)'),
        contentType: z
          .string()
          .optional()
          .describe('Ignored: the type is detected from the image bytes. Kept so existing callers still validate.'),
      },
      annotations: { readOnlyHint: false },
    },
    async (args, services) => {
      if (!args.url && !args.data) throw new Error('Provide either url or data');
      const result = await uploadImage(services, args);
      // Lead with the bare UUID so agents can grep it without JSON-parsing the
      // human text. structuredContent reliably carries { uuid, width, height }.
      return ok(
        `${result.uuid}\nUploaded image. UUID: ${result.uuid}` +
          (result.width ? ` (${result.width}x${result.height})` : ''),
        { ...result }
      );
    }
  );
};
