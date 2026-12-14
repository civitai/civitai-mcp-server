import { z } from 'zod';
import type { ToolModule } from '../server.js';
import { displayDate, ok, type Services } from './helpers.js';
import { uploadImage } from './images.js';
import { PROCESSING_ADVICE } from '../lib/ingestion.js';

/**
 * Post creation & publishing (post.* / image.*).
 *
 * The flagship community gap: an agent can generate images but, without this,
 * can't share them. `create_post` now wraps the single composite app endpoint
 * `post.createWithImages` (mutation/POST, guarded, MediaWrite):
 *
 *   1. (optional) upload_image for any image given by URL -> UUID
 *   2. build images[] with sequential `index` (the `url` field is the upload UUID,
 *      NOT an http URL — same rule as article covers)
 *   3. ONE call to post.createWithImages (atomic; the server handles cleanup if a
 *      part fails, so there is no orphan-draft window to clean up client-side)
 *
 * post.createWithImages output `publishedAt` is a Date — callers reading
 * structuredContent should treat it as a Date string.
 *
 * Requires the MediaWrite scope on the API key (a Full key works).
 */

interface PostRow {
  id: number;
  title?: string | null;
  detail?: string | null;
  publishedAt?: string | Date | null;
  nsfwLevel?: number;
  imageCount?: number;
  user?: { id?: number; username?: string };
}

interface CreateWithImagesResult {
  id: number;
  title?: string | null;
  detail?: string | null;
  modelVersionId?: number | null;
  collectionId?: number | null;
  publishedAt?: string | Date | null;
  imageIds?: number[];
  nsfwLevel?: number;
}

/** One image to attach. Exactly one of uuid / url is required. */
const postImageInput = z
  .object({
    uuid: z.string().optional().describe('Pre-uploaded image UUID (from upload_image)'),
    url: z.string().url().optional().describe('Remote image URL (uploaded automatically to get a UUID)'),
    width: z.number().int().optional().describe('Image width in px'),
    height: z.number().int().optional().describe('Image height in px'),
    type: z.enum(['image', 'video', 'audio']).optional().describe('Media type (default image)'),
    techniques: z
      .array(z.string())
      .optional()
      .describe('Technique names for this image, e.g. "txt2img", "img2img", "inpainting" (case-insensitive; an unknown name is an error that lists the valid ones)'),
    hideMeta: z
      .boolean()
      .optional()
      .describe("Hide this image's prompt and generation data from other viewers (the post editor's Hide prompt toggle)"),
  })
  .refine((v) => !!v.uuid || !!v.url, { message: 'Each image needs a uuid or a url' });

/** Resolve a post image input to the UUID post.createWithImages expects. */
async function resolveImageUuid(
  services: Services,
  img: { uuid?: string; url?: string; width?: number; height?: number }
): Promise<{ uuid: string; width?: number; height?: number }> {
  if (img.uuid) return { uuid: img.uuid, width: img.width, height: img.height };
  const up = await uploadImage(services, { url: img.url! });
  return { uuid: up.uuid, width: img.width ?? up.width, height: img.height ?? up.height };
}

interface Technique {
  id: number;
  name: string;
}

/** Map technique names to ids via technique.getAll; throws on an unknown name, before anything is created. */
async function resolveTechniqueIds(services: Services, names: string[]): Promise<Map<string, number>> {
  const all = await services.trpc.call<Technique[]>('technique.getAll', undefined, 'GET');
  const byName = new Map((all ?? []).map((t) => [t.name.toLowerCase(), t.id]));
  const unknown = names.filter((n) => !byName.has(n.toLowerCase()));
  if (unknown.length) {
    throw new Error(
      `Unknown technique(s): ${unknown.join(', ')}. Valid techniques: ${(all ?? []).map((t) => t.name).join(', ')}`
    );
  }
  return new Map(names.map((n) => [n, byName.get(n.toLowerCase())!]));
}

export const postTools: ToolModule = (reg) => {
  reg(
    'create_post',
    {
      title: 'Create (and optionally publish) a post',
      description:
        'Create a Civitai image post and attach images in order. This is the primary way to share creative work. ' +
        'Wraps the composite `post.createWithImages` endpoint in ONE atomic call: the server creates the post, ' +
        'attaches every image (in the given order), and optionally publishes — handling cleanup itself if any part fails. ' +
        'Each image is supplied by a pre-uploaded UUID or a URL (uploaded automatically first). ' +
        'Set publish=true to publish immediately (default false leaves it as a draft you can publish later with publish_post). ' +
        'Per image, `techniques` sets its techniques and `hideMeta` hides its prompt. These are applied to the draft before it is published; if applying them fails, the post is left as a draft and the error names it. ' +
        'New images are processing until their scan finishes and stay hidden until then (returned as processingImageIds); do not delete the post meanwhile. ' +
        'Requires an onboarded, non-muted account and the MediaWrite scope (a Full API key works).',
      inputSchema: {
        title: z.string().optional().describe('Post title'),
        detail: z.string().optional().describe('Post description/detail (HTML or plain text)'),
        images: z.array(postImageInput).min(1).describe('Images to attach, in order'),
        tags: z.array(z.string()).optional().describe('Tag names'),
        modelVersionId: z
          .number()
          .int()
          .optional()
          .describe('Associate the post (and its images) with this model version id'),
        collectionId: z.number().int().optional().describe('Add the post to this contest/collection'),
        publish: z.boolean().default(false).describe('Publish immediately (else leave as draft)'),
      },
      annotations: { readOnlyHint: false },
    },
    async (args, services) => {
      services.auth.requireKey();

      const techniqueNames = [...new Set(args.images.flatMap((img) => img.techniques ?? []))];
      const techniqueIds = techniqueNames.length
        ? await resolveTechniqueIds(services, techniqueNames)
        : new Map<string, number>();
      // post.createWithImages ignores per-image techniques and hideMeta, so they are set on
      // the draft afterwards, and the post is published only once they are in place.
      const hasImageSettings = args.images.some((img) => img.techniques?.length || img.hideMeta);

      // Resolve each image to its upload UUID and build images[] with sequential
      // index. `url` carries the UUID (not an http URL), same as article covers.
      const images: Array<Record<string, unknown>> = [];
      for (let i = 0; i < args.images.length; i++) {
        const src = args.images[i]!;
        const resolved = await resolveImageUuid(services, src);
        const img: Record<string, unknown> = {
          url: resolved.uuid,
          index: i,
          type: src.type ?? 'image',
        };
        if (resolved.width) img.width = resolved.width;
        if (resolved.height) img.height = resolved.height;
        if (args.modelVersionId) img.modelVersionId = args.modelVersionId;
        images.push(img);
      }

      const input: Record<string, unknown> = { images, publish: args.publish && !hasImageSettings };
      if (args.title) input.title = args.title;
      if (args.detail) input.detail = args.detail;
      if (args.tags?.length) input.tags = args.tags;
      if (args.modelVersionId) input.modelVersionId = args.modelVersionId;
      if (args.collectionId) input.collectionId = args.collectionId;

      const res = await services.trpc.call<CreateWithImagesResult>('post.createWithImages', input);
      if (!res?.id) throw new Error('post.createWithImages did not return an id');

      const imageIds = res.imageIds ?? [];
      const url = `${services.config.webUrl}/posts/${res.id}`;
      let publishedAt = res.publishedAt ?? null;

      if (hasImageSettings) {
        let step = 'setting its image techniques/hideMeta';
        try {
          // imageIds come back in index order, which is the order of args.images.
          if (imageIds.length !== args.images.length) {
            throw new Error(`expected ${args.images.length} image ids, got ${imageIds.length}`);
          }
          const pairs = args.images.flatMap((img, i) =>
            (img.techniques ?? []).map((name) => ({ imageId: imageIds[i]!, techniqueId: techniqueIds.get(name)! }))
          );
          if (pairs.length) await services.trpc.call('image.addTechniques', { data: pairs });
          for (let i = 0; i < args.images.length; i++) {
            if (args.images[i]!.hideMeta) {
              await services.trpc.call('post.updateImage', { id: imageIds[i]!, hideMeta: true });
            }
          }
          if (args.publish) {
            step = 'publishing it';
            const publish: Record<string, unknown> = { id: res.id, publishedAt: new Date().toISOString() };
            if (args.collectionId) publish.collectionId = args.collectionId;
            await services.trpc.call('post.update', publish, 'POST', { publishedAt: ['Date'] });
            publishedAt = publish.publishedAt as string;
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Post ${res.id} was created as a draft, but ${step} failed${
              args.publish ? ', so it is not published' : ''
            }: ${reason}. Draft: ${url}`
          );
        }
      }
      // Every attached image is a new row that the site has only just queued for
      // scanning (its scan result arrives later, by callback), so all of them are
      // still processing when this returns, and stay hidden until scanned.
      const processingImageIds = imageIds;
      const processingNote = processingImageIds.length
        ? `\nImages processing: ${processingImageIds.join(', ')}. ${PROCESSING_ADVICE}`
        : '';
      return ok(
        `Post ${args.publish ? 'created and published' : 'created (draft)'}.\nID: ${res.id}\nImages attached: ${imageIds.length}\nURL: ${url}${processingNote}`,
        {
          ok: true,
          id: res.id,
          imageIds,
          processingImageIds,
          published: args.publish,
          publishedAt,
          nsfwLevel: res.nsfwLevel,
          url,
        }
      );
    }
  );

  reg(
    'get_post',
    {
      title: 'Get post',
      description: 'Fetch a post by ID (wraps post.get): title, publishedAt, image count, author.',
      inputSchema: { id: z.number().int().describe('Post ID') },
      annotations: { readOnlyHint: true },
      // Not public: Civitai answers an anonymous tRPC call with 401 ("Please use
      // the public API instead"), so this read needs a key although it never
      // calls requireKey(). Only REST (/api/v1) tools run anonymously.
    },
    async (args, services) => {
      const post = await services.trpc.call<PostRow | null>('post.get', { id: args.id }, 'GET');
      if (!post) throw new Error(`Post ${args.id} not found (or not visible to your account)`);
      const text = [
        `Post #${post.id}${post.title ? ` — ${post.title}` : ''}`,
        `By: ${post.user?.username ?? `user#${post.user?.id}`}`,
        `Published: ${displayDate(post.publishedAt) ?? '(draft)'}`,
        `URL: ${services.config.webUrl}/posts/${post.id}`,
      ].join('\n');
      return ok(text, {
        id: post.id,
        title: post.title,
        publishedAt: post.publishedAt,
        published: !!post.publishedAt,
      });
    }
  );

  reg(
    'publish_post',
    {
      title: 'Publish post',
      description:
        'Publish a draft post by setting publishedAt to now via post.update (with the required superjson Date hint). ' +
        'Idempotent-ish: re-publishing simply re-stamps publishedAt. Requires an onboarded account (post.update is verified).',
      inputSchema: {
        id: z.number().int().describe('Post ID to publish'),
        collectionId: z.number().int().optional().describe('Optionally (re)assign the post to a collection'),
      },
      annotations: { readOnlyHint: false },
    },
    async (args, services) => {
      services.auth.requireKey();
      const input: Record<string, unknown> = { id: args.id, publishedAt: new Date().toISOString() };
      if (args.collectionId) input.collectionId = args.collectionId;
      const res = await services.trpc.call<PostRow>('post.update', input, 'POST', {
        publishedAt: ['Date'],
      });
      return ok(`Post ${args.id} published.\nURL: ${services.config.webUrl}/posts/${args.id}`, {
        ok: true,
        id: args.id,
        publishedAt: res?.publishedAt ?? input.publishedAt,
      });
    }
  );

  reg(
    'delete_post',
    {
      title: 'Delete post',
      description: 'Delete a post you own (or any post, if moderator). Wraps post.delete.',
      inputSchema: { id: z.number().int().describe('Post ID to delete') },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (args, services) => {
      services.auth.requireKey();
      await services.trpc.call('post.delete', { id: args.id });
      return ok(`Post ${args.id} deleted.`, { ok: true, id: args.id });
    }
  );
};
