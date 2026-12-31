// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { VaultFile } from '../../types';
import { useRefState } from '../useRefState';
import { AUTO_REFRESH_AFTER_MS, useDriveSync } from '../useDriveSync';

// ---- Fake Google Drive -----------------------------------------------------
const drive = vi.hoisted(() => ({
  /** What Drive holds, by local file id. */
  files: new Map<string, string>(),
  token: 'tok' as string | null,
  imports: 0,
  /** Runs while a download is in flight (to simulate a save landing meanwhile). */
  duringImport: null as null | (() => Promise<void>),
}));

vi.mock('../../utils/googleAuth', () => ({
  subscribeDriveStatus: (fn: (s: string) => void) => {
    fn('connected');
    return () => {};
  },
  testDriveConnection: async () => ({ ok: true }),
  getAccessToken: async () => drive.token,
}));

const toFile = (id: string, content: string): VaultFile => ({
  id,
  name: id.split('/').pop()!,
  path: id,
  folder: id.split('/')[0],
  content,
  frontmatter: {},
  createdAt: 0,
  updatedAt: 0,
  driveFileId: `drive-${id}`,
});

vi.mock('../../utils/googleDrive', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/googleDrive')>();
  return {
    ...actual,
    withDriveFileLock: (_k: string, fn: () => Promise<unknown>) => fn(),
    saveFileToDrive: async (file: VaultFile) => {
      drive.files.set(file.id, file.content);
      return { fileId: `drive-${file.id}`, isNew: false, modifiedTime: new Date().toISOString() };
    },
    subscribeDriveSaves: () => () => {},
    importVaultFromDrive: async () => {
      drive.imports++;
      // Snapshot first, like a real download that started before anything else happened.
      const files = [...drive.files].map(([id, c]) => toFile(id, c));
      if (drive.duringImport) await drive.duringImport();
      return { files, failedPaths: new Set<string>() };
    },
  };
});

// ---- Harness ---------------------------------------------------------------
const NOTE = 'notes/plan.md';
const TRAILHEAD = 'trailhead/start.md';

function useHarness(initial: VaultFile[]) {
  const [files, updateFiles, filesRef] = useRefState<VaultFile[]>(() => initial);
  const [unsavedFileIds, updateUnsaved, unsavedRef] = useRefState<Set<string>>(() => new Set());
  const [, setSelected] = useState<string | null>(NOTE);
  const sync = useDriveSync({
    enabled: true,
    driveStatus: 'connected',
    setDriveStatus: () => {},
    files,
    filesRef,
    updateFiles,
    unsavedFileIds,
    unsavedRef,
    updateUnsaved,
    setSelectedFileId: setSelected,
    notify: () => {},
    activeFileId: null,
  });
  const edit = (id: string, text: string) => {
    updateFiles((prev) => prev.map((f) => (f.id === id ? { ...f, content: text } : f)));
    sync.markUnsaved([id]);
  };
  return { ...sync, filesRef, edit };
}

type Harness = { current: ReturnType<typeof useHarness> };
const contentOf = (h: Harness, id: string) =>
  h.current.filesRef.current.find((f) => f.id === id)?.content;

/** Simulates coming back to the tab (e.g. reopening mdlife on an iPad). */
async function returnToApp() {
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
  });
}

async function setup() {
  drive.files.set(NOTE, 'v1');
  drive.files.set(TRAILHEAD, '# Start');
  const { result } = renderHook(() =>
    useHarness([toFile(NOTE, 'v1'), toFile(TRAILHEAD, '# Start')]),
  );
  await act(async () => {
    await result.current.refreshFromDrive(true);
  });
  return result;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-31T10:00:00Z'));
  drive.files.clear();
  drive.token = 'tok';
  drive.imports = 0;
  drive.duringImport = null;
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('reloading the vault from Drive (useDriveSync)', () => {
  it('reloads when you come back after a while, showing edits made on another device', async () => {
    const result = await setup();
    drive.files.set(NOTE, 'edited on the laptop');

    vi.setSystemTime(Date.now() + AUTO_REFRESH_AFTER_MS + 1);
    await returnToApp();

    await waitFor(() => expect(contentOf(result, NOTE)).toBe('edited on the laptop'));
    expect(drive.imports).toBe(2);
  });

  it("doesn't reload again when you only just loaded", async () => {
    await setup();
    vi.setSystemTime(Date.now() + 5_000);
    await returnToApp();
    expect(drive.imports).toBe(1);
  });

  it("doesn't try to reload when not signed in to Drive", async () => {
    await setup();
    drive.token = null;
    vi.setSystemTime(Date.now() + AUTO_REFRESH_AFTER_MS + 1);
    await returnToApp();
    expect(drive.imports).toBe(1);
  });

  it('keeps edits made in this browser that are not in Drive yet', async () => {
    const result = await setup();
    act(() => result.current.edit(NOTE, 'typed on the iPad'));
    drive.files.set(NOTE, 'edited on the laptop');

    vi.setSystemTime(Date.now() + AUTO_REFRESH_AFTER_MS + 1);
    await returnToApp();

    await waitFor(() => expect(drive.imports).toBe(2));
    expect(contentOf(result, NOTE)).toBe('typed on the iPad');
  });

  it('keeps an edit that finished saving while the download was running', async () => {
    const result = await setup();
    act(() => result.current.edit(NOTE, 'just typed'));
    // The download snapshot still has 'v1'; the save lands before the download finishes.
    drive.duringImport = async () => {
      drive.duringImport = null;
      await result.current.flushSaves();
    };
    await act(async () => {
      await result.current.refreshFromDrive(true);
    });
    expect(drive.files.get(NOTE)).toBe('just typed');
    expect(contentOf(result, NOTE)).toBe('just typed');
  });
});
