"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Mermaid } from "./Mermaid";

interface MarkdownProps {
  children: string;
}

export function Markdown({ children }: MarkdownProps) {
  return (
    <div className="markdown-body text-sm leading-relaxed text-neutral-200">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ children }) => (
            <h1 className="mb-3 mt-5 text-xl font-semibold text-neutral-100">{children}</h1>
          ),
          h2: ({ children }) => (
            <h2 className="mb-2 mt-5 border-b border-neutral-800 pb-1 text-base font-semibold uppercase tracking-wider text-neutral-300">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="mb-2 mt-4 text-sm font-semibold text-neutral-200">{children}</h3>
          ),
          p: ({ children }) => <p className="mb-3 text-neutral-200">{children}</p>,
          ul: ({ children }) => (
            <ul className="mb-3 list-disc space-y-1 pl-5 text-neutral-200">{children}</ul>
          ),
          ol: ({ children }) => (
            <ol className="mb-3 list-decimal space-y-1 pl-5 text-neutral-200">{children}</ol>
          ),
          li: ({ children }) => <li className="text-neutral-200">{children}</li>,
          strong: ({ children }) => (
            <strong className="font-semibold text-neutral-100">{children}</strong>
          ),
          em: ({ children }) => <em className="italic text-neutral-300">{children}</em>,
          // M14.3: ```mermaid blocks render as live SVG diagrams via the
          // lazy-loaded Mermaid component. Other fenced code (including
          // any language) and inline code render as monospace text. Note
          // react-markdown wraps fenced code in <pre><code>, so a mermaid
          // block ends up as <pre><Mermaid /></pre> — visually fine since
          // the mermaid host div escapes the pre's whitespace styling.
          code: ({ className, children }) => {
            const lang = /language-(\w+)/.exec(className ?? "")?.[1];
            if (lang === "mermaid") {
              return <Mermaid chart={String(children)} />;
            }
            return (
              <code className="rounded bg-neutral-800 px-1 py-0.5 font-mono text-xs text-neutral-100">
                {children}
              </code>
            );
          },
          pre: ({ children }) => (
            <pre className="my-3 overflow-x-auto rounded bg-transparent p-0 text-xs">
              {children}
            </pre>
          ),
          a: ({ children, href }) => (
            <a
              href={href}
              className="text-blue-400 underline hover:text-blue-300"
              target="_blank"
              rel="noreferrer"
            >
              {children}
            </a>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
