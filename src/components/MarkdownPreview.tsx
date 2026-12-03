import React, {
  createContext,
  useCallback,
  useContext,
  useDeferredValue,
  useMemo,
  useRef,
  useState,
} from 'react';
import ReactMarkdown, { Components, defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Calendar,
  Tag,
  Target,
  Rocket,
  Bot,
  Copy,
  Check,
  Zap,
  ArrowUpRight,
  ExternalLink,
  Sparkles,
  Link2,
  ListTodo,
} from 'lucide-react';
import { VaultFile } from '../types';
import {
  extractWikiLinks,
  getTaskLineIndexMap,
  splitFrontmatterBlock,
  resolveWikiTarget,
} from '../utils/markdownParser';
import { getTopLevelFolder, isSkillFile } from '../utils/fileKinds';
import { collectOpenTasks, isTrailheadFile } from '../utils/trailhead';
import { MermaidDiagram } from './MermaidDiagram';

interface MarkdownPreviewProps {
  file: VaultFile;
  allFiles: VaultFile[];
  onNavigateToFile: (filenameOrPath: string) => void;
  onToggleCheckbox: (index: number) => void;
  onOpenSkillPlayground: (file: VaultFile) => void;
  /** Toggles a task in another file (the open-task list on start.md). */
  onToggleTaskInFile?: (fileId: string, taskIndex: number) => void;
}

/**
 * Allow the internal `wiki:` scheme (generated from [[WikiLinks]]) and `tel:` links,
 * which react-markdown's default sanitizer would strip; everything else goes through
 * the default (safe) transform.
 */
const previewUrlTransform = (url: string): string => {
  if (/^(wiki|tel):/i.test(url)) return url;
  return defaultUrlTransform(url);
};

/** Turns [[target|alias]] / [[target]] outside code into `wiki:` links the preview renders. */
const wikiLinksToMarkdown = (markdown: string): string => {
  const codeBlockRegex = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\r\n]*`)/g;
  return markdown
    .split(codeBlockRegex)
    .map((part) => {
      // If code block or inline code, leave unchanged
      if (part.startsWith('`') || part.startsWith('~~~')) {
        return part;
      }
      return part.replace(/\[\[([^\]\r\n]+)\]\]/g, (_, inner) => {
        const pipeIdx = inner.indexOf('|');
        let target: string;
        let label: string;
        if (pipeIdx !== -1) {
          target = inner.substring(0, pipeIdx).trim();
          label = inner.substring(pipeIdx + 1).trim();
        } else {
          target = inner.trim();
          label = target;
        }
        return `[${label}](wiki:${encodeURIComponent(target)})`;
      });
    })
    .join('');
};

// Helper to extract plain text string from ReactNode (used for heading IDs)
const getNodeText = (node: React.ReactNode): string => {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(getNodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node) && node.props?.children) {
    return getNodeText(node.props.children);
  }
  return '';
};

const slugify = (text: string) =>
  text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

interface PreviewContextValue {
  allFiles: VaultFile[];
  /** Folder of the note being previewed; [[links]] prefer files closest to it. */
  fromFolder: string;
  taskLineMap: Map<number, number>;
  onNavigateToFile: (filenameOrPath: string) => void;
  onToggleCheckbox: (index: number) => void;
}

const PreviewContext = createContext<PreviewContextValue | null>(null);
/** Task index of the nearest enclosing task list item (derived from its source line). */
const TaskIndexContext = createContext<number | undefined>(undefined);

const usePreviewContext = () => {
  const ctx = useContext(PreviewContext);
  if (!ctx) throw new Error('MarkdownPreview components must be rendered inside PreviewContext');
  return ctx;
};

const TaskCheckbox: React.FC<{ checked?: boolean }> = ({ checked }) => {
  const { onToggleCheckbox } = usePreviewContext();
  const taskIndex = useContext(TaskIndexContext);
  const canToggle = taskIndex !== undefined;
  return (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      disabled={!canToggle}
      aria-label={checked ? 'Mark task as not done' : 'Mark task as done'}
      onChange={() => {
        if (canToggle) onToggleCheckbox(taskIndex);
      }}
      className="w-4 h-4 mt-0.5 rounded text-stone-900 border-stone-300 focus:ring-stone-500 cursor-pointer align-middle accent-stone-900 shrink-0 disabled:cursor-default"
    />
  );
};

const PreviewLink: React.FC<{ href?: string; children?: React.ReactNode }> = ({
  href,
  children,
}) => {
  const { allFiles, fromFolder, onNavigateToFile } = usePreviewContext();
  if (!href) return <span>{children}</span>;

  // 1. Internal Wiki-Link generated from [[WikiLinks]]
  if (href.startsWith('wiki:')) {
    const target = decodeURIComponent(href.slice(5));
    const matchedFile = resolveWikiTarget(target, allFiles, { folder: fromFolder });

    return (
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onNavigateToFile(target);
        }}
        title={
          matchedFile
            ? `Jump to file: ${matchedFile.name} (${matchedFile.folder})`
            : `Navigate to: ${target}`
        }
        className={`inline-flex items-center gap-1 px-1.5 py-0.5 mx-0.5 rounded text-xs font-mono font-medium transition-all group align-baseline cursor-pointer ${
          matchedFile
            ? 'bg-amber-100/70 hover:bg-amber-200/80 text-amber-950 border border-amber-300/80 hover:shadow-2xs'
            : 'bg-stone-100 hover:bg-stone-200 text-stone-600 border border-dashed border-stone-300'
        }`}
      >
        <span
          aria-hidden="true"
          className="text-amber-600 font-bold select-none text-[11px] group-hover:text-amber-700"
        >
          [[
        </span>
        <span className="font-sans font-medium text-stone-900 group-hover:underline underline-offset-2">
          {children}
        </span>
        <span
          aria-hidden="true"
          className="text-amber-600 font-bold select-none text-[11px] group-hover:text-amber-700"
        >
          ]]
        </span>
        <ArrowUpRight className="w-3 h-3 text-amber-700 opacity-60 group-hover:opacity-100 shrink-0" />
      </button>
    );
  }

  // 2. In-document anchor (#heading-id)
  if (href.startsWith('#')) {
    const anchorId = href.slice(1);
    return (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          const targetEl =
            document.getElementById(anchorId) || document.getElementById(slugify(anchorId));
          if (targetEl) {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          } else {
            onNavigateToFile(anchorId);
          }
        }}
        className="text-blue-600 hover:text-blue-800 underline underline-offset-2 font-medium cursor-pointer"
      >
        {children}
      </a>
    );
  }

  // 3. External web, mailto or tel URL
  const isExternal = /^https?:\/\//i.test(href) || /^mailto:/i.test(href) || /^tel:/i.test(href);

  if (isExternal) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-0.5 text-blue-600 hover:text-blue-800 underline underline-offset-2 font-medium cursor-pointer transition-colors group"
        title={`Open external link: ${href}`}
      >
        <span>{children}</span>
        <ExternalLink className="w-3 h-3 text-blue-500 opacity-70 group-hover:opacity-100 shrink-0 inline ml-0.5" />
      </a>
    );
  }

  // 4. Internal relative file path (e.g. "goals/ai-systems-mastery.md" or "weekly-review.md")
  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const clean = href.replace(/^\.?\//, '');
        onNavigateToFile(clean);
      }}
      className="inline-flex items-center gap-0.5 text-blue-600 hover:text-blue-800 underline underline-offset-2 font-medium cursor-pointer align-baseline"
      title={`Jump to: ${href}`}
    >
      <span>{children}</span>
      <ArrowUpRight className="w-3 h-3 text-blue-500 opacity-60 shrink-0 inline ml-0.5" />
    </button>
  );
};

const TaskListItem: React.FC<{ line?: number; children?: React.ReactNode }> = ({
  line,
  children,
}) => {
  const { taskLineMap } = usePreviewContext();
  const taskIndex = line !== undefined ? taskLineMap.get(line) : undefined;
  return (
    <TaskIndexContext.Provider value={taskIndex}>
      <li className="list-none -ml-4 flex items-start gap-2 py-0.5 text-sm text-stone-800">
        {children}
      </li>
    </TaskIndexContext.Provider>
  );
};

// Stable component map (module level so React never remounts rendered nodes between edits)
const markdownComponents: Components = {
  h1: ({ children }) => (
    <h1
      id={slugify(getNodeText(children))}
      className="text-2xl font-bold tracking-tight text-stone-950 mt-6 mb-3 pb-2 border-b border-stone-200 scroll-mt-6"
    >
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2
      id={slugify(getNodeText(children))}
      className="text-xl font-bold tracking-tight text-stone-900 mt-5 mb-2 scroll-mt-6"
    >
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3
      id={slugify(getNodeText(children))}
      className="text-base font-semibold tracking-tight text-stone-900 mt-4 mb-1.5 scroll-mt-6"
    >
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4
      id={slugify(getNodeText(children))}
      className="text-sm font-semibold tracking-tight text-stone-900 mt-3 mb-1 scroll-mt-6"
    >
      {children}
    </h4>
  ),
  p: ({ children }) => <p className="my-2.5 text-sm text-stone-700 leading-relaxed">{children}</p>,
  ul: ({ children }) => (
    <ul className="my-2 space-y-1 pl-5 list-disc text-sm text-stone-800">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2 space-y-1 pl-5 list-decimal text-sm text-stone-800">{children}</ol>
  ),
  li: ({ children, className, node }) => {
    if (className?.includes('task-list-item')) {
      return <TaskListItem line={node?.position?.start.line}>{children}</TaskListItem>;
    }
    return <li className="text-sm py-0.5 text-stone-800 leading-relaxed">{children}</li>;
  },
  input: ({ type, checked, node: _node, ...props }) => {
    if (type === 'checkbox') {
      return <TaskCheckbox checked={checked} />;
    }
    return <input type={type} checked={checked} {...props} />;
  },
  del: ({ children }) => <del className="line-through text-stone-400">{children}</del>,
  blockquote: ({ children }) => (
    <blockquote className="border-l-4 border-stone-400 pl-4 py-1 italic my-3 text-stone-600 bg-stone-50/70 rounded-r text-sm">
      {children}
    </blockquote>
  ),
  code: ({ children, className }) => {
    const isBlock = className && className.includes('language-');
    if (isBlock && /\blanguage-mermaid\b/.test(className)) {
      return <MermaidDiagram code={String(children).replace(/\n$/, '')} />;
    }
    if (isBlock) {
      return (
        <div className="relative group my-3">
          <pre className="keep-light-palette bg-stone-950 text-stone-100 p-3.5 rounded-lg text-xs font-mono overflow-x-auto border border-stone-800">
            <code>{children}</code>
          </pre>
        </div>
      );
    }
    return (
      <code className="px-1.5 py-0.5 rounded bg-stone-100 text-stone-800 font-mono text-xs border border-stone-200">
        {children}
      </code>
    );
  },
  table: ({ children }) => (
    <div className="overflow-x-auto my-5 rounded-xl border border-stone-200/90 shadow-2xs bg-white">
      <table className="w-full min-w-full text-left border-collapse text-xs md:text-sm">
        {children}
      </table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="bg-stone-100/90 text-stone-900 border-b border-stone-200 font-semibold">
      {children}
    </thead>
  ),
  tbody: ({ children }) => <tbody className="divide-y divide-stone-100 bg-white">{children}</tbody>,
  tr: ({ children, className }) => (
    <tr className={`hover:bg-stone-50/80 transition-colors ${className || ''}`}>{children}</tr>
  ),
  th: ({ children, style, align, className }) => (
    <th
      style={style}
      align={align}
      className={`px-4 py-2.5 text-xs font-semibold text-stone-800 tracking-wider uppercase border-b border-stone-200 ${
        className || ''
      }`}
    >
      {children}
    </th>
  ),
  td: ({ children, style, align, className }) => (
    <td
      style={style}
      align={align}
      className={`px-4 py-2.5 text-xs md:text-sm text-stone-700 align-middle leading-normal ${className || ''}`}
    >
      {children}
    </td>
  ),
  a: ({ href, children }) => <PreviewLink href={href}>{children}</PreviewLink>,
};

const remarkPlugins = [remarkGfm];

export const MarkdownPreview: React.FC<MarkdownPreviewProps> = ({
  file,
  allFiles,
  onNavigateToFile,
  onToggleCheckbox,
  onOpenSkillPlayground,
  onToggleTaskInFile,
}) => {
  const [copied, setCopied] = useState(false);
  const { frontmatter, content } = file;
  const topFolder = getTopLevelFolder(file);
  const isSkill = isSkillFile(file);

  // Rendering markdown is the expensive part: let typing stay responsive and catch up after.
  const deferredContent = useDeferredValue(content);
  const deferredAllFiles = useDeferredValue(allFiles);

  // Strip frontmatter from preview body
  const bodyContent = useMemo(() => splitFrontmatterBlock(deferredContent).body, [deferredContent]);

  // Source line -> task index, using the same rule as toggleCheckboxInMarkdown
  const taskLineMap = useMemo(() => getTaskLineIndexMap(bodyContent), [bodyContent]);

  // Keep latest callbacks without invalidating the memoized markdown tree
  const navigateRef = useRef(onNavigateToFile);
  /* eslint-disable react-hooks/refs -- "latest value in a ref" pattern (intentional, see eslint.config.js) */
  navigateRef.current = onNavigateToFile;
  const toggleRef = useRef(onToggleCheckbox);
  toggleRef.current = onToggleCheckbox;
  /* eslint-enable react-hooks/refs */
  const stableNavigate = useCallback((target: string) => navigateRef.current(target), []);
  const stableToggle = useCallback((index: number) => toggleRef.current(index), []);

  const contextValue = useMemo<PreviewContextValue>(
    () => ({
      allFiles: deferredAllFiles,
      fromFolder: file.folder,
      taskLineMap,
      onNavigateToFile: stableNavigate,
      onToggleCheckbox: stableToggle,
    }),
    [deferredAllFiles, file.folder, taskLineMap, stableNavigate, stableToggle],
  );

  const copyContent = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch (err) {
      console.error('Failed to copy markdown:', err);
    }
  };

  // Preprocess [[WikiLinks]] in markdown content outside code blocks
  const processedContent = useMemo(() => wikiLinksToMarkdown(bodyContent), [bodyContent]);

  const renderedMarkdown = useMemo(
    () => (
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        components={markdownComponents}
        urlTransform={previewUrlTransform}
      >
        {processedContent}
      </ReactMarkdown>
    ),
    [processedContent],
  );

  // Files whose [[WikiLinks]] point at this file
  const backlinks = useMemo(() => {
    return deferredAllFiles
      .filter(
        (f) =>
          f.id !== file.id &&
          extractWikiLinks(f.content).some(
            (link) => resolveWikiTarget(link, deferredAllFiles, f)?.id === file.id,
          ),
      )
      .sort((a, b) => (a.frontmatter.title || a.name).localeCompare(b.frontmatter.title || b.name));
  }, [deferredAllFiles, file.id]);

  return (
    <div className="flex-1 overflow-y-auto bg-white p-6 md:p-8 max-w-4xl mx-auto w-full">
      {/* Frontmatter Metadata Card */}
      <div className="mb-6 p-4 rounded-xl bg-stone-50 border border-stone-200">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-stone-200/80">
          <div className="flex items-center gap-2 flex-wrap">
            {/* Category Tag */}
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold uppercase tracking-wider bg-stone-200 text-stone-800">
              {topFolder === 'goals' && <Target className="w-3 h-3 text-amber-700" />}
              {topFolder === 'projects' && <Rocket className="w-3 h-3 text-blue-700" />}
              {topFolder === 'skills' && <Bot className="w-3 h-3 text-emerald-700" />}
              {file.folder}
            </span>

            {/* Status */}
            {frontmatter.status && (
              <span
                className={`px-2 py-0.5 rounded-md text-[11px] font-medium uppercase font-mono ${
                  frontmatter.status === 'completed'
                    ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                    : frontmatter.status === 'active' || frontmatter.status === 'in-progress'
                      ? 'bg-amber-100 text-amber-800 border border-amber-200'
                      : 'bg-stone-100 text-stone-700 border border-stone-200'
                }`}
              >
                {frontmatter.status}
              </span>
            )}

            {/* Priority */}
            {frontmatter.priority && (
              <span className="px-2 py-0.5 rounded-md text-[11px] font-medium text-stone-600 bg-white border border-stone-200">
                Priority:{' '}
                <strong className="capitalize text-stone-900">{frontmatter.priority}</strong>
              </span>
            )}

            {/* Target Date */}
            {frontmatter.target_date && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium text-stone-600 bg-white border border-stone-200">
                <Calendar className="w-3 h-3 text-stone-400" />
                {frontmatter.target_date}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {isSkill && (
              <button
                type="button"
                id="btn-test-skill-banner"
                onClick={() => onOpenSkillPlayground(file)}
                className="inline-flex items-center gap-1.5 px-3 py-1 bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold rounded-lg shadow-xs transition-colors"
              >
                <Zap className="w-3.5 h-3.5" />
                Assemble Prompt
              </button>
            )}

            <button
              type="button"
              id="btn-copy-raw-md"
              onClick={copyContent}
              className="inline-flex items-center gap-1 px-2.5 py-1 bg-white hover:bg-stone-100 border border-stone-200 text-stone-700 text-xs font-medium rounded-lg transition-colors"
            >
              {copied ? (
                <>
                  <Check className="w-3 h-3 text-emerald-600" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3 text-stone-400" />
                  Copy .md
                </>
              )}
            </button>
          </div>
        </div>

        {/* Tags & Skill Attributes */}
        <div className="pt-2.5 flex flex-col gap-2 text-xs">
          {frontmatter.tags && frontmatter.tags.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <Tag className="w-3 h-3 text-stone-400" />
              {frontmatter.tags.map((tag) => (
                <span
                  key={tag}
                  className="px-2 py-0.5 rounded-full text-[11px] bg-stone-200/80 text-stone-700 font-mono"
                >
                  #{tag}
                </span>
              ))}
            </div>
          )}

          {/* Connected Relationships */}
          {frontmatter.goal_id && (
            <div className="flex items-center gap-1.5 text-stone-600">
              <Target className="w-3.5 h-3.5 text-amber-600" />
              <span>Parent Goal:</span>
              <button
                type="button"
                onClick={() => onNavigateToFile(frontmatter.goal_id!)}
                className="inline-flex items-center gap-0.5 text-blue-600 hover:underline font-mono font-medium"
              >
                {frontmatter.goal_id}
                <ArrowUpRight className="w-3 h-3" />
              </button>
            </div>
          )}

          {frontmatter.linked_projects && frontmatter.linked_projects.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap text-stone-600">
              <Rocket className="w-3.5 h-3.5 text-blue-600" />
              <span>Linked Projects:</span>
              {frontmatter.linked_projects.map((proj) => (
                <button
                  key={proj}
                  type="button"
                  onClick={() => onNavigateToFile(proj)}
                  className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded bg-blue-50 hover:bg-blue-100 text-blue-800 border border-blue-200 font-mono text-[11px]"
                >
                  {proj}
                  <ArrowUpRight className="w-2.5 h-2.5" />
                </button>
              ))}
            </div>
          )}

          {frontmatter.assigned_skills && frontmatter.assigned_skills.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap text-stone-600">
              <Bot className="w-3.5 h-3.5 text-emerald-600" />
              <span>Assigned Skills:</span>
              {frontmatter.assigned_skills.map((skill) => (
                <button
                  key={skill}
                  type="button"
                  onClick={() => onNavigateToFile(skill)}
                  className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 font-mono text-[11px]"
                >
                  {skill}
                  <ArrowUpRight className="w-2.5 h-2.5" />
                </button>
              ))}
            </div>
          )}

          {/* Skill specifics */}
          {frontmatter.role && (
            <div className="flex items-center gap-1.5 text-stone-700">
              <Sparkles className="w-3.5 h-3.5 text-amber-500" />
              <span className="font-medium">Agent Persona:</span>
              <span>{frontmatter.role}</span>
              {frontmatter.model && (
                <span className="ml-2 font-mono text-[10px] px-1.5 py-0.5 rounded bg-stone-200 text-stone-800">
                  {frontmatter.model}
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Rendered Markdown Body with custom components */}
      <div className="prose prose-stone max-w-none text-stone-800 leading-relaxed font-sans">
        <PreviewContext.Provider value={contextValue}>{renderedMarkdown}</PreviewContext.Provider>
      </div>

      {/* start.md: live copy of every open task in the (non-archived) vault */}
      {isTrailheadFile(file) && (
        <PreviewContext.Provider value={contextValue}>
          <OpenTasksSection
            allFiles={allFiles}
            onNavigateToFile={onNavigateToFile}
            onToggleTaskInFile={onToggleTaskInFile}
          />
        </PreviewContext.Provider>
      )}

      {/* Backlinks: files that [[link]] to this one */}
      <section
        aria-labelledby="preview-backlinks-heading"
        className="mt-10 pt-4 border-t border-stone-200 text-xs"
      >
        <h2
          id="preview-backlinks-heading"
          className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-stone-500 mb-2"
        >
          <Link2 className="w-3.5 h-3.5 text-stone-400" />
          Backlinks ({backlinks.length})
        </h2>
        {backlinks.length === 0 ? (
          <p className="text-[11px] text-stone-400 italic">
            No other files link here yet. Reference this file with [[
            {file.name.replace(/\.md$/, '')}]].
          </p>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {backlinks.map((source) => (
              <li key={source.id}>
                <button
                  type="button"
                  onClick={() => onNavigateToFile(source.path)}
                  title={`Open ${source.path}`}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-stone-50 hover:bg-amber-50 border border-stone-200 hover:border-amber-300 text-stone-700 transition-colors cursor-pointer"
                >
                  <span className="font-medium truncate max-w-[220px]">
                    {source.frontmatter.title || source.name}
                  </span>
                  <span className="text-[10px] font-mono text-stone-400">/{source.folder}</span>
                  <ArrowUpRight className="w-3 h-3 text-stone-400 shrink-0" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
};

/** Task text rendered inline (bold, code, links and [[WikiLinks]] keep working). */
const INLINE_TASK_ELEMENTS = ['p', 'strong', 'em', 'del', 'code', 'a', 'br'];
const inlineTaskComponents: Components = {
  p: ({ children }) => <>{children}</>,
  a: ({ href, children }) => <PreviewLink href={href}>{children}</PreviewLink>,
  code: ({ children }) => (
    <code className="px-1 py-0.5 rounded bg-stone-100 text-stone-800 font-mono text-[0.9em]">
      {children}
    </code>
  ),
};

/**
 * Escapes markdown that would start a block (heading, quote, list, rule) at the start of the
 * text, so "- [ ] 1. call bank" shows "1. call bank" instead of a nested list.
 */
const escapeLeadingBlockSyntax = (text: string) =>
  text
    .replace(/^(\d+)([.)])(?=\s|$)/, '$1\\$2') // ordered list "1. "
    .replace(/^(#{1,6}(?=\s|$)|>|[-*+](?=\s|$))/, '\\$1') // heading, quote, bullet
    .replace(/^([-*_])(?=(?:\s*\1){2,}\s*$)/, '\\$1'); // thematic break "---" / "***"

/** One task's text; memoized so typing elsewhere doesn't re-parse every task. */
const TaskText = React.memo<{ text: string }>(({ text }) => (
  <span className="leading-snug">
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      components={inlineTaskComponents}
      urlTransform={previewUrlTransform}
      allowedElements={INLINE_TASK_ELEMENTS}
      unwrapDisallowed
    >
      {wikiLinksToMarkdown(escapeLeadingBlockSyntax(text))}
    </ReactMarkdown>
  </span>
));
TaskText.displayName = 'TaskText';

const OpenTasksSection: React.FC<{
  allFiles: VaultFile[];
  onNavigateToFile: (filenameOrPath: string) => void;
  onToggleTaskInFile?: (fileId: string, taskIndex: number) => void;
}> = ({ allFiles, onNavigateToFile, onToggleTaskInFile }) => {
  // Uses the live (not deferred) files, so a task index always matches the current source text.
  const groups = useMemo(() => collectOpenTasks(allFiles), [allFiles]);
  const total = groups.reduce((n, g) => n + g.tasks.length, 0);

  return (
    <section
      aria-labelledby="preview-open-tasks-heading"
      className="mt-10 pt-4 border-t border-stone-200"
    >
      <h2
        id="preview-open-tasks-heading"
        className="flex items-center gap-1.5 text-sm font-bold text-stone-900 mb-1"
      >
        <ListTodo className="w-4 h-4 text-orange-600" />
        Open Tasks Across the Vault ({total})
      </h2>
      <p className="text-[11px] text-stone-400 mb-4">
        Every unchecked box in the vault's markdown files (archived files left out). Checking one
        here checks it in its file.
      </p>
      {groups.length === 0 ? (
        <p className="text-xs text-stone-400 italic">No open tasks. Nice work!</p>
      ) : (
        <div className="space-y-5">
          {groups.map(({ file, tasks }) => (
            <div key={file.id}>
              <h3 className="text-sm font-semibold text-stone-900 mb-1.5">
                <button
                  type="button"
                  onClick={() => onNavigateToFile(file.path)}
                  title={`Open ${file.path}`}
                  className="inline-flex items-baseline gap-2 text-left hover:underline cursor-pointer"
                >
                  <span>{file.frontmatter.title || file.name}</span>
                  <span className="text-[11px] font-mono font-normal text-stone-400">
                    {file.path}
                  </span>
                </button>
              </h3>
              <ul className="space-y-1">
                {tasks.map((task) => (
                  <li
                    key={task.taskIndex}
                    className="flex items-start gap-2 text-sm text-stone-700"
                  >
                    <input
                      type="checkbox"
                      checked={false}
                      disabled={!onToggleTaskInFile}
                      aria-label={`Mark "${task.text}" in ${file.name} as done`}
                      onChange={() => onToggleTaskInFile?.(file.id, task.taskIndex)}
                      className="w-4 h-4 mt-0.5 rounded text-stone-900 border-stone-300 focus:ring-stone-500 cursor-pointer accent-stone-900 shrink-0 disabled:cursor-default"
                    />
                    <TaskText text={task.text} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
