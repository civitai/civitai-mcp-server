import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseConfig } from '../src/config.js';
import { buildServices, type Services, type ToolResult } from '../src/tools/helpers.js';

const { safeFetchUrl } = vi.hoisted(() => ({ safeFetchUrl: vi.fn() }));
vi.mock('../src/lib/safe-fetch.js', () => ({ safeFetchUrl }));

const { uploadImage, imageTools } = await import('../src/tools/images.js');

/**
 * upload_image only uploads bytes that are a supported image format, and PUTs
 * them with the type detected from the bytes, whatever the caller or the
 * source URL claims.
 */
const NOT_AN_IMAGE = /Content is not a supported image \(PNG, JPEG, GIF, WebP or AVIF\)/;

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
  Buffer.from('IHDR'),
  Buffer.from([0, 0, 0, 64, 0, 0, 0, 32, 8, 6, 0, 0, 0]),
]);
const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([10, 0, 20, 0, 0, 0, 0])]);
const jpeg = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // SOI + APP0 (len 4)
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x30, 0x00, 0x40, 0x03, 0x01, 0x22, 0x00, // SOF0 48x64
]);
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(8)]);
const avif = Buffer.concat([
  Buffer.from([0, 0, 0, 0x1c]),
  Buffer.from('ftypavif'),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from('avifmif1miaf'),
  Buffer.alloc(8),
]);
// Major brand is generic; AVIF is named only among the compatible brands.
const avifCompatible = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypmif1'),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from('mif1avif'),
  Buffer.alloc(8),
]);

const html = Buffer.from('<!doctype html><html><body>hello</body></html>');
const json = Buffer.from('{"hello":"world"}');
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(12)]);

let services: Services;
let presign: ReturnType<typeof vi.fn>;
let put: ReturnType<typeof vi.fn>;

beforeEach(() => {
  services = buildServices(parseConfig({ CIVITAI_API_URL: 'https://x.test' }), 'caller-key');
  presign = vi.fn(async () => ({ id: 'uuid-1', uploadURL: 'https://bucket.test/put' }));
  vi.spyOn(services.rest, 'post').mockImplementation(presign as never);
  put = vi.fn(async () => new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', put);
});

afterEach(() => {
  vi.restoreAllMocks();
  safeFetchUrl.mockReset();
});

/** The remote URL answers with these bytes and this Content-Type. */
function serve(bytes: Buffer, contentType: string) {
  safeFetchUrl.mockResolvedValue(new Response(bytes, { status: 200, headers: { 'content-type': contentType } }));
}

const putContentType = () => (put.mock.calls[0]![1] as RequestInit & { headers: Record<string, string> }).headers['Content-Type'];

describe('uploadImage refuses content that is not an image', () => {
  it.each([
    ['HTML', html, 'text/html'],
    ['JSON', json, 'application/json'],
    ['an MP4 video', mp4, 'video/mp4'],
    ['an empty body', Buffer.alloc(0), 'image/png'],
  ])('%s from a URL: no presign, no PUT', async (_label, bytes, type) => {
    serve(bytes, type);
    await expect(uploadImage(services, { url: 'https://example.test/a' })).rejects.toThrow(NOT_AN_IMAGE);
    expect(presign).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    ['HTML', html],
    ['JSON', json],
  ])('%s as base64 data: no presign, no PUT', async (_label, bytes) => {
    await expect(uploadImage(services, { data: bytes.toString('base64') })).rejects.toThrow(NOT_AN_IMAGE);
    expect(presign).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('HTML or JSON served as image/png, with the caller also saying image/png, is refused', async () => {
    for (const bytes of [html, json]) {
      serve(bytes, 'image/png');
      await expect(
        uploadImage(services, { url: 'https://example.test/a.png', contentType: 'image/png' })
      ).rejects.toThrow(NOT_AN_IMAGE);
      await expect(
        uploadImage(services, { data: `data:image/png;base64,${bytes.toString('base64')}`, contentType: 'image/png' })
      ).rejects.toThrow(NOT_AN_IMAGE);
    }
    expect(presign).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('the upload_image tool returns the refusal without uploading', async () => {
    let handler!: (args: Record<string, unknown>, s: Services) => Promise<ToolResult>;
    imageTools(((_name: string, _config: unknown, h: typeof handler) => {
      handler = h;
    }) as never);
    serve(html, 'image/png');
    await expect(handler({ url: 'https://example.test/a.png' }, services)).rejects.toThrow(NOT_AN_IMAGE);
    expect(put).not.toHaveBeenCalled();
  });
});

describe('uploadImage uploads supported images with the detected type', () => {
  it.each([
    ['PNG', png, 'image/png', { width: 64, height: 32 }],
    ['GIF', gif, 'image/gif', { width: 10, height: 20 }],
    ['JPEG', jpeg, 'image/jpeg', { width: 64, height: 48 }],
    ['WebP', webp, 'image/webp', {}],
    ['AVIF', avif, 'image/avif', {}],
    ['AVIF (compatible brand)', avifCompatible, 'image/avif', {}],
  ])('%s from a URL with a wrong Content-Type is PUT as the detected type', async (_l, bytes, type, dims) => {
    serve(bytes, 'application/octet-stream');
    const out = await uploadImage(services, { url: 'https://example.test/a', contentType: 'text/plain' });
    expect(presign).toHaveBeenCalledWith('/image-upload', { contentType: type });
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toBe('https://bucket.test/put');
    expect(putContentType()).toBe(type);
    expect(Buffer.from(put.mock.calls[0]![1].body as Buffer).equals(bytes)).toBe(true);
    expect(out).toEqual({ uuid: 'uuid-1', contentType: type, ...dims });
  });

  it.each([
    ['PNG', png, 'image/png'],
    ['JPEG', jpeg, 'image/jpeg'],
    ['AVIF', avif, 'image/avif'],
  ])('%s as base64 data labelled image/gif is PUT as the detected type', async (_l, bytes, type) => {
    await uploadImage(services, { data: `data:image/gif;base64,${bytes.toString('base64')}`, contentType: 'image/gif' });
    expect(putContentType()).toBe(type);
    expect(presign).toHaveBeenCalledWith('/image-upload', { contentType: type });
  });

  it('the presign body type and the PUT Content-Type are the same string', async () => {
    serve(png, 'application/octet-stream');
    await uploadImage(services, { url: 'https://example.test/a' });
    const body = presign.mock.calls[0]![1] as { contentType: string };
    expect(body.contentType).toBe('image/png');
    expect(putContentType()).toBe(body.contentType);
  });
});
