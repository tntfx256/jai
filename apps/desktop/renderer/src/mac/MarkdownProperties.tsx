import { useId, type ReactNode } from "react";

/**
 * A Markdown file's front matter (the `---` block at its top), shown as properties above its text in the Files preview
 * (docs/design/file-explorer.md, "Front matter as properties"). Every value is text as written in the file; keys keep the file's order.
 * Nested values are indented under their key, a list of words is a row of chips, and a block that isn't valid YAML is shown as written.
 */
export type PropertyMap = { entries: [string, PropertyValue][] };
export type PropertyValue = string | null | PropertyValue[] | PropertyMap;

export type FrontMatter =
  | { kind: "properties"; data: PropertyMap }
  | { kind: "unreadable"; text: string };

const isMap = (value: PropertyValue): value is PropertyMap =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const empty = <span className="fp-props-empty">Empty</span>;

function Value({ value }: { value: PropertyValue }): ReactNode {
  if (value === null) return empty;
  if (typeof value === "string") return value;
  if (isMap(value)) return value.entries.length === 0 ? empty : <Rows data={value} />;
  if (value.length === 0) return empty;
  if (value.every((item) => item === null || typeof item === "string"))
    return (
      <span className="fp-props-chips">
        {value.map((item, i) => (
          <span key={i} className="fp-props-chip">
            {item ?? empty}
            {/* Copied or read aloud, the chips are a list. */}
            {i < value.length - 1 && <span className="sr-only">, </span>}
          </span>
        ))}
      </span>
    );
  return (
    <ol className="fp-props-items">
      {value.map((item, i) => (
        <li key={i}>
          <Value value={item} />
        </li>
      ))}
    </ol>
  );
}

function Rows({ data }: { data: PropertyMap }) {
  return (
    <dl className="fp-props-rows">
      {data.entries.map(([key, value], i) => (
        <div key={i} className="fp-props-row" data-nested={isMap(value) || undefined}>
          <dt>{key}</dt>
          <dd>
            <Value value={value} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function MarkdownProperties({ front }: { front: FrontMatter }) {
  const title = useId();
  return (
    <section className="fp-props" aria-labelledby={title}>
      <p id={title} className="fp-props-title">
        Properties
      </p>
      {front.kind === "properties" ? (
        <Rows data={front.data} />
      ) : (
        <>
          <p className="fp-props-note" role="note">
            Not valid YAML, so it is shown as written.
          </p>
          <pre className="fp-props-raw">
            <code>{front.text}</code>
          </pre>
        </>
      )}
    </section>
  );
}
