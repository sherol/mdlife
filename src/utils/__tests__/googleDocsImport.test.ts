import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../googleAuth', () => ({
  isScopeError: (status: number, body: string) =>
    status === 403 && /insufficient authentication scopes/i.test(body),
  reportMissingGoogleAccess: vi.fn(),
  MISSING_GOOGLE_ACCESS_MESSAGE: 'missing access',
}));

import { fetchGoogleDocData, PICK_DOC_FIRST_MESSAGE } from '../googleDocs';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchGoogleDocData without access to all Docs', () => {
  it('imports a Doc mdlife may open', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          title: 'Plan',
          body: {
            content: [{ paragraph: { elements: [{ textRun: { content: 'Hello\n' } }] } }],
          },
        }),
      ),
    );
    const doc = await fetchGoogleDocData('doc1', 'tok');
    expect(doc.title).toBe('Plan');
    expect(doc.markdown).toContain('Hello');
  });

  it('asks to pick a Doc that was only pasted as a link', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: { message: 'File not found: doc2.' } }, 404)),
    );
    await expect(fetchGoogleDocData('doc2', 'tok')).rejects.toThrow(PICK_DOC_FIRST_MESSAGE);
  });
});
