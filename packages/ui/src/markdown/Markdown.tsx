import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

export type LinkPolicy = "inert" | "external";

interface MdNode {
  type: string;
  children?: MdNode[];
}

/** Raw HTML in a message ("wrap it in <Sheet>") shows as the text that was
 *  typed. Without this, rehype-sanitize drops it and the words vanish. */
function remarkHtmlAsText() {
  const walk = (node: MdNode) => {
    if (node.type === "html") node.type = "text";
    node.children?.forEach(walk);
  };
  return walk;
}

/** Memoized: the mobile chat re-renders every second while live, and a
 *  thread of long reports must not re-run the markdown pipeline each tick. */
export const Markdown = memo(function Markdown({
  text,
  linkPolicy,
  className,
}: {
  text: string;
  linkPolicy: LinkPolicy;
  className?: string;
}) {
  const components: Components = {
    h1: ({ children }) => <div className="md-heading md-h1">{children}</div>,
    h2: ({ children }) => <div className="md-heading md-h2">{children}</div>,
    h3: ({ children }) => <div className="md-heading md-h3">{children}</div>,
    h4: ({ children }) => <div className="md-heading md-h3">{children}</div>,
    h5: ({ children }) => <div className="md-heading md-h3">{children}</div>,
    h6: ({ children }) => <div className="md-heading md-h3">{children}</div>,
    a: ({ children, href }) =>
      linkPolicy === "inert" ? (
        <span className="md-link" title={href}>
          {children}
        </span>
      ) : (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      ),
    // Wide tables scroll inside their own box instead of widening the page.
    table: ({ children }) => (
      <div className="md-table-wrap">
        <table>{children}</table>
      </div>
    ),
  };
  // remark-gfm: tables, strikethrough, task lists and autolinks, as agents
  // write them (#212). remark-breaks: the legacy renderer emitted <br> for
  // single newlines inside a paragraph; spoken summaries rely on that rhythm.
  // singleTilde off: "~/.cursor (or ~/.claude)" must not render struck out.
  return (
    <div className={className}>
      <ReactMarkdown
        remarkPlugins={[[remarkGfm, { singleTilde: false }], remarkBreaks, remarkHtmlAsText]}
        rehypePlugins={[rehypeSanitize]}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
