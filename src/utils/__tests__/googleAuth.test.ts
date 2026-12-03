import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const firebase = vi.hoisted(() => ({
  signInWithPopup: vi.fn(),
  setCustomParameters: vi.fn(),
  credentialFromResult: vi.fn(),
}));

vi.mock('firebase/app', () => ({ getApps: () => [{}], initializeApp: vi.fn() }));
vi.mock('firebase/auth', () => {
  class GoogleAuthProvider {
    static credentialFromResult = firebase.credentialFromResult;
    addScope() {}
    setCustomParameters(params: unknown) {
      firebase.setCustomParameters(params);
    }
  }
  return {
    getAuth: () => ({}),
    GoogleAuthProvider,
    signInWithPopup: firebase.signInWithPopup,
    onAuthStateChanged: vi.fn(),
    signOut: vi.fn(),
  };
});

import {
  DRIVE_FILE_SCOPE,
  MISSING_DRIVE_ACCESS_MESSAGE,
  MissingDriveAccessError,
  googleSignIn,
  subscribeDriveStatus,
  testDriveConnection,
  tokenHasDriveAccess,
} from '../googleAuth';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const ALL_SCOPES = `openid ${DRIVE_FILE_SCOPE} https://www.googleapis.com/auth/documents.readonly`;
const fetchMock = vi.fn();

/** Signs in with a token whose granted scopes Google reports as `scope`. */
function mockSignIn(scope: string) {
  firebase.signInWithPopup.mockResolvedValue({
    user: { email: 'me@example.com' },
    _tokenResponse: { oauthExpireIn: 3600 },
  });
  firebase.credentialFromResult.mockReturnValue({ accessToken: 'tok' });
  fetchMock.mockImplementation(async (url: string) =>
    url.startsWith('https://oauth2.googleapis.com/tokeninfo') ? json({ scope }) : json({}),
  );
}

function trackStatus() {
  const seen: { status: string; error?: string }[] = [];
  const unsubscribe = subscribeDriveStatus((status, details) =>
    seen.push({ status, error: details?.error }),
  );
  return { seen, unsubscribe, last: () => seen[seen.length - 1] };
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
  firebase.setCustomParameters.mockReset();
});

describe('tokenHasDriveAccess', () => {
  it('is true when Google lists the Drive scope', async () => {
    fetchMock.mockResolvedValue(json({ scope: ALL_SCOPES }));
    expect(await tokenHasDriveAccess('tok')).toBe(true);
  });

  it('is false when the Drive box was unticked', async () => {
    fetchMock.mockResolvedValue(json({ scope: 'openid email profile' }));
    expect(await tokenHasDriveAccess('tok')).toBe(false);
  });

  it("doesn't block sign-in when the lookup fails", async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await tokenHasDriveAccess('tok')).toBe(true);
    fetchMock.mockResolvedValue(json({ error: 'invalid_token' }, 400));
    expect(await tokenHasDriveAccess('tok')).toBe(true);
  });
});

describe('googleSignIn', () => {
  it('rejects a sign-in without Drive access and asks Google for consent next time', async () => {
    const status = trackStatus();
    mockSignIn('openid email profile');
    await expect(googleSignIn()).rejects.toBeInstanceOf(MissingDriveAccessError);
    expect(status.last()).toEqual({ status: 'disconnected', error: MISSING_DRIVE_ACCESS_MESSAGE });

    mockSignIn(ALL_SCOPES);
    const result = await googleSignIn();
    expect(firebase.setCustomParameters).toHaveBeenLastCalledWith({ prompt: 'consent' });
    expect(result?.accessToken).toBe('tok');
    expect(status.last().status).toBe('connected');

    // Once Drive access is granted, later sign-ins skip the forced consent screen.
    await googleSignIn();
    expect(firebase.setCustomParameters).toHaveBeenLastCalledWith({});
    status.unsubscribe();
  });
});

describe('testDriveConnection', () => {
  beforeEach(async () => {
    mockSignIn(ALL_SCOPES);
    await googleSignIn();
  });

  it('stays connected through a network hiccup', async () => {
    const status = trackStatus();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const res = await testDriveConnection();
    expect(res.ok).toBe(false);
    expect(status.last().status).toBe('connected');
    status.unsubscribe();
  });

  it('stays connected through a Google outage or rate limit', async () => {
    const status = trackStatus();
    fetchMock.mockResolvedValue(json({ error: { message: 'Backend Error' } }, 503));
    await testDriveConnection();
    expect(status.last().status).toBe('connected');
    fetchMock.mockResolvedValue(json({ error: { message: 'User rate limit exceeded' } }, 403));
    await testDriveConnection();
    expect(status.last().status).toBe('connected');
    status.unsubscribe();
  });

  it('explains a missing Drive permission and forces consent on the next sign-in', async () => {
    const status = trackStatus();
    fetchMock.mockResolvedValue(
      json({ error: { message: 'Request had insufficient authentication scopes.' } }, 403),
    );
    const res = await testDriveConnection();
    expect(res).toEqual({ ok: false, error: MISSING_DRIVE_ACCESS_MESSAGE });
    expect(status.last()).toEqual({ status: 'disconnected', error: MISSING_DRIVE_ACCESS_MESSAGE });

    mockSignIn(ALL_SCOPES);
    await googleSignIn();
    expect(firebase.setCustomParameters).toHaveBeenLastCalledWith({ prompt: 'consent' });
    status.unsubscribe();
  });

  it('marks the session expired on a 401', async () => {
    const status = trackStatus();
    fetchMock.mockResolvedValue(json({}, 401));
    const res = await testDriveConnection();
    expect(res.expired).toBe(true);
    expect(status.last().status).toBe('expired');
    status.unsubscribe();
  });
});
