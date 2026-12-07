/**
 * Utilities for Google Docs import and Google Picker integration.
 * Fetches Google Docs via Docs API v1 or Drive Export v3,
 * and converts the structural document AST to rich Markdown.
 */

import firebaseConfig from '../../firebase-applet-config.json';
import { getErrorMessage } from './errors';
import {
  isScopeError,
  MISSING_GOOGLE_ACCESS_MESSAGE,
  reportMissingGoogleAccess,
} from './googleAuth';

/** The parts of the gapi loader and the Google Picker API this module uses. */
interface GapiLoader {
  load(name: 'picker', options: { callback: () => void; onerror: () => void }): void;
}

interface PickerDocument {
  id: string;
  name?: string;
  url?: string;
  mimeType?: string;
}

interface PickerResponse {
  action: string;
  docs?: PickerDocument[];
}

interface PickerDocsView {
  setMimeTypes(mimeTypes: string): PickerDocsView;
  setMode(mode: string): PickerDocsView;
}

interface PickerInstance {
  setVisible(visible: boolean): void;
}

interface PickerBuilderInstance {
  addView(view: PickerDocsView): PickerBuilderInstance;
  setOAuthToken(token: string): PickerBuilderInstance;
  setAppId(appId: string): PickerBuilderInstance;
  setOrigin(origin: string): PickerBuilderInstance;
  setTitle(title: string): PickerBuilderInstance;
  setCallback(callback: (data: PickerResponse) => void): PickerBuilderInstance;
  build(): PickerInstance;
}

interface GooglePickerNamespace {
  picker: {
    DocsView: new (viewId: string) => PickerDocsView;
    PickerBuilder: new () => PickerBuilderInstance;
    ViewId: { DOCS: string };
    DocsViewMode: { LIST: string };
    Action: { PICKED: string; CANCEL: string };
  };
}

declare global {
  interface Window {
    gapi?: GapiLoader;
    google?: Partial<GooglePickerNamespace>;
  }
}

/** The parts of a Docs API v1 `Document` that the Markdown conversion reads. */
interface DocsTextRun {
  content?: string;
  textStyle?: {
    bold?: boolean;
    italic?: boolean;
    strikethrough?: boolean;
    link?: { url?: string };
    weightedFontFamily?: { fontFamily?: string };
  };
}

interface DocsParagraph {
  elements?: { textRun?: DocsTextRun }[];
  paragraphStyle?: { namedStyleType?: string };
  bullet?: { listId: string; nestingLevel?: number };
}

interface DocsStructuralElement {
  paragraph?: DocsParagraph;
  table?: { tableRows?: { tableCells?: { content?: DocsStructuralElement[] }[] }[] };
}

export interface GoogleDocsDocument {
  title?: string;
  body?: { content?: DocsStructuralElement[] };
  lists?: Record<
    string,
    { listProperties?: { nestingLevels?: { glyphType?: string }[] } } | undefined
  >;
}

export interface GoogleDocMetadata {
  id: string;
  name: string;
  url?: string;
  mimeType?: string;
}

/**
 * Extracts a Google Document ID from a full Docs URL or returns the raw ID.
 * Examples:
 *   https://docs.google.com/document/d/1ABCxyz-123_456/edit#heading=h.abc -> 1ABCxyz-123_456
 *   https://drive.google.com/file/d/1ABCxyz-123_456/view -> 1ABCxyz-123_456
 *   1ABCxyz-123_456 -> 1ABCxyz-123_456
 */
export function extractGoogleDocId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Check for docs.google.com or drive.google.com URLs
  const docUrlMatch = trimmed.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (docUrlMatch && docUrlMatch[1]) {
    return docUrlMatch[1];
  }

  // Check for ?id= query param
  const idParamMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idParamMatch && idParamMatch[1]) {
    return idParamMatch[1];
  }

  // Raw alphanumeric ID (Google Docs IDs are typically 25-60 chars)
  if (/^[a-zA-Z0-9_-]{15,100}$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

/**
 * Dynamically loads the Google API client script (gapi) and initializes the Picker library.
 */
let pickerLoadPromise: Promise<void> | null = null;

export function loadGooglePickerApi(): Promise<void> {
  if (pickerLoadPromise) return pickerLoadPromise;

  pickerLoadPromise = new Promise((resolve, reject) => {
    // If gapi with picker is already present
    if (window.google?.picker) {
      resolve();
      return;
    }

    const onGapiLoaded = () => {
      if (!window.gapi) {
        reject(new Error('Google API client failed to load'));
        return;
      }
      window.gapi.load('picker', {
        callback: () => {
          if (window.google?.picker) {
            resolve();
          } else {
            reject(new Error('Google Picker library failed to initialize'));
          }
        },
        onerror: () => reject(new Error('Failed to load Google Picker component')),
      });
    };

    if (window.gapi) {
      onGapiLoaded();
      return;
    }

    // Inject script tag
    const script = document.createElement('script');
    script.src = 'https://apis.google.com/js/api.js';
    script.async = true;
    script.defer = true;
    script.onload = onGapiLoaded;
    script.onerror = () => reject(new Error('Failed to load https://apis.google.com/js/api.js'));
    document.head.appendChild(script);
  });
  // Don't cache a failure (e.g. a network blip): the next call tries again.
  pickerLoadPromise.catch(() => {
    pickerLoadPromise = null;
  });

  return pickerLoadPromise;
}

export interface PickedDriveFile {
  id: string;
  name: string;
  url?: string;
  mimeType?: string;
}

export interface OpenDrivePickerOptions {
  accessToken: string;
  mimeType: string;
  title: string;
  onPicked: (file: PickedDriveFile) => void;
  onCancel?: () => void;
  onError?: (err: Error) => void;
}

/**
 * Launches the official Google Picker dialog filtered to one file type.
 * The app ID (Cloud project number) makes the pick grant mdlife's drive.file access to that file,
 * so it can be read and edited afterwards without broader Drive scopes.
 */
export async function openDrivePicker({
  accessToken,
  mimeType,
  title,
  onPicked,
  onCancel,
  onError,
}: OpenDrivePickerOptions): Promise<void> {
  try {
    await loadGooglePickerApi();

    const google = window.google;
    if (!google?.picker) {
      throw new Error('Google Picker is not available');
    }
    const pickerApi = google.picker;

    // Determine the safe origin for iframe embedding
    const pickerOrigin =
      window.location.ancestorOrigins && window.location.ancestorOrigins.length > 0
        ? window.location.ancestorOrigins[window.location.ancestorOrigins.length - 1]
        : window.location.origin;

    const view = new pickerApi.DocsView(pickerApi.ViewId.DOCS);
    view.setMimeTypes(mimeType);
    view.setMode(pickerApi.DocsViewMode.LIST);

    const picker = new pickerApi.PickerBuilder()
      .addView(view)
      .setOAuthToken(accessToken)
      .setAppId(firebaseConfig.messagingSenderId)
      .setOrigin(pickerOrigin)
      .setTitle(title)
      .setCallback((data) => {
        if (data.action === pickerApi.Action.PICKED) {
          const doc = data.docs?.[0];
          if (doc) {
            onPicked({
              id: doc.id,
              name: doc.name || 'Untitled',
              url: doc.url,
              mimeType: doc.mimeType,
            });
          }
        } else if (data.action === pickerApi.Action.CANCEL) {
          if (onCancel) onCancel();
        }
      })
      .build();

    picker.setVisible(true);
  } catch (err) {
    console.error('Failed to open Google Picker:', err);
    // Callers only read `message`; wrap non-Error values without changing it.
    if (onError) onError(err instanceof Error ? err : new Error(getErrorMessage(err)));
    else throw err;
  }
}

/**
 * Launches the official Google Picker dialog to select a Google Doc.
 */
export interface OpenPickerOptions {
  accessToken: string;
  onDocSelected: (doc: GoogleDocMetadata) => void;
  onCancel?: () => void;
  onError?: (err: Error) => void;
}

export function openGoogleDocsPicker({
  accessToken,
  onDocSelected,
  onCancel,
  onError,
}: OpenPickerOptions): Promise<void> {
  return openDrivePicker({
    accessToken,
    mimeType: 'application/vnd.google-apps.document',
    title: 'Select a Google Doc to Import into Vault',
    onPicked: onDocSelected,
    onCancel,
    onError,
  });
}

export const PICK_DOC_FIRST_MESSAGE =
  "mdlife can't open this Google Doc from its link. mdlife can only see Docs you choose " +
  'yourself, so click "Browse with Google Drive Picker" and select the Doc there.';

/**
 * Fetches the document from Google Docs API v1 or falls back to Drive export.
 */
export async function fetchGoogleDocData(
  documentId: string,
  accessToken: string,
): Promise<{ title: string; markdown: string }> {
  // 1. Try Google Docs API v1
  try {
    const res = await fetch(`https://docs.googleapis.com/v1/documents/${documentId}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (res.ok) {
      const docData: GoogleDocsDocument = await res.json();
      const title = docData.title || 'Untitled Document';
      const markdown = convertGoogleDocToMarkdown(docData);
      return { title, markdown };
    }
  } catch (err) {
    console.warn('Docs API fetch failed, trying Drive export fallback:', err);
  }

  // 2. Fallback: Google Drive Export endpoint
  const exportRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${documentId}/export?mimeType=text/plain`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  );

  if (!exportRes.ok) {
    const errText = await exportRes.text().catch(() => '');
    if (isScopeError(exportRes.status, errText)) {
      reportMissingGoogleAccess();
      throw new Error(MISSING_GOOGLE_ACCESS_MESSAGE);
    }
    if (exportRes.status === 403 || exportRes.status === 404) {
      // drive.file only reaches Docs mdlife created or that were picked in the Google Picker.
      throw new Error(PICK_DOC_FIRST_MESSAGE);
    }
    let errDetail = 'Failed to fetch Google Document';
    try {
      errDetail = JSON.parse(errText).error?.message || errDetail;
    } catch {
      errDetail = `${exportRes.status} ${exportRes.statusText}`;
    }
    throw new Error(errDetail);
  }

  const plainText = await exportRes.text();

  // Try to get file metadata for title
  let title = 'Google Doc Import';
  try {
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${documentId}?fields=name`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
    );
    if (metaRes.ok) {
      const meta = await metaRes.json();
      if (meta.name) title = meta.name;
    }
  } catch {
    // Ignore and keep fallback title
  }

  return {
    title,
    markdown: plainText,
  };
}

/**
 * Converts Google Docs API v1 document JSON representation to clean Markdown.
 */
export function convertGoogleDocToMarkdown(doc: GoogleDocsDocument): string {
  const content = doc?.body?.content;
  if (!Array.isArray(content) || content.length === 0) {
    return '';
  }

  const lines: string[] = [];
  const listsInfo = doc.lists || {};

  for (const element of content) {
    if (element.paragraph) {
      const p = element.paragraph;
      const namedStyle = p.paragraphStyle?.namedStyleType || 'NORMAL_TEXT';
      const bullet = p.bullet;

      let prefix = '';
      if (namedStyle === 'HEADING_1') prefix = '# ';
      else if (namedStyle === 'HEADING_2') prefix = '## ';
      else if (namedStyle === 'HEADING_3') prefix = '### ';
      else if (namedStyle === 'HEADING_4') prefix = '#### ';
      else if (namedStyle === 'HEADING_5') prefix = '##### ';
      else if (namedStyle === 'HEADING_6') prefix = '###### ';
      else if (namedStyle === 'TITLE') prefix = '# ';
      else if (namedStyle === 'SUBTITLE') prefix = '> ';

      if (bullet) {
        const nest = bullet.nestingLevel || 0;
        const indent = '  '.repeat(nest);
        const listDesc = listsInfo[bullet.listId];
        const isOrdered = listDesc?.listProperties?.nestingLevels?.[nest]?.glyphType !== undefined;
        prefix = indent + (isOrdered ? '1. ' : '- ');
      }

      let paragraphText = '';
      if (Array.isArray(p.elements)) {
        for (const elem of p.elements) {
          if (elem.textRun) {
            let text = elem.textRun.content || '';
            const style = elem.textRun.textStyle || {};

            // Trailing newlines should be stripped before formatting and restored after
            const hasTrailingNewline = text.endsWith('\n');
            if (hasTrailingNewline) {
              text = text.slice(0, -1);
            }

            if (text.length > 0) {
              // Code / Monospace font
              const isMono =
                style.weightedFontFamily?.fontFamily?.toLowerCase().includes('mono') ||
                style.weightedFontFamily?.fontFamily?.toLowerCase().includes('consolas') ||
                style.weightedFontFamily?.fontFamily?.toLowerCase().includes('courier');

              if (isMono) {
                text = `\`${text}\``;
              } else {
                if (style.bold && style.italic) {
                  text = `***${text}***`;
                } else if (style.bold) {
                  text = `**${text}**`;
                } else if (style.italic) {
                  text = `*${text}*`;
                }

                if (style.strikethrough) {
                  text = `~~${text}~~`;
                }

                if (style.link?.url) {
                  text = `[${text}](${style.link.url})`;
                }
              }
            }

            paragraphText += text;
            if (hasTrailingNewline && !bullet && !prefix.startsWith('#')) {
              // preserve intentional paragraphs
            }
          }
        }
      }

      if (paragraphText.trim().length === 0 && !prefix) {
        // Blank line
        lines.push('');
      } else {
        lines.push(prefix + paragraphText);
      }
    } else if (element.table) {
      // Convert table to markdown table
      const rows = element.table.tableRows;
      if (Array.isArray(rows) && rows.length > 0) {
        lines.push('');
        let isFirstRow = true;

        for (const row of rows) {
          const cells = row.tableCells || [];
          const cellTexts = cells.map((cell) => {
            const cellParas: string[] = [];
            if (Array.isArray(cell.content)) {
              for (const cellElem of cell.content) {
                if (cellElem.paragraph?.elements) {
                  const txt = cellElem.paragraph.elements
                    .map((e) => e.textRun?.content || '')
                    .join('')
                    .replace(/\n+/g, ' ')
                    .trim();
                  if (txt) cellParas.push(txt);
                }
              }
            }
            return cellParas.join(' ') || ' ';
          });

          lines.push(`| ${cellTexts.join(' | ')} |`);

          if (isFirstRow) {
            lines.push(`| ${cells.map(() => '---').join(' | ')} |`);
            isFirstRow = false;
          }
        }
        lines.push('');
      }
    }
  }

  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
