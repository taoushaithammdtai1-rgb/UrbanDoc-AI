import { useEffect, useRef } from "react";
import DiscussionText from "./DiscussionText";
import { downloadFile } from "./lib/download";
import type { researchPublicWeb } from "./lib/webResearch";

export default function WebResearchResult({ result, question }: {
  result: Awaited<ReturnType<typeof researchPublicWeb>>;
  question: string;
}) {
  const widget = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!widget.current) return;
    if (!result.suggestions) {
      widget.current.shadowRoot?.replaceChildren();
      return;
    }
    const root = widget.current.shadowRoot ?? widget.current.attachShadow({ mode: "open" });
    const template = document.createElement("template");
    template.innerHTML = result.suggestions;
    const allowed = new Set(["style", "div", "span", "a", "svg", "g", "path", "circle", "rect", "polygon", "title"]);
    for (const node of template.content.querySelectorAll("*")) {
      const tag = node.localName.toLowerCase();
      if (!allowed.has(tag)) {
        node.remove();
        continue;
      }
      for (const name of node.getAttributeNames()) {
        const value = node.getAttribute(name) ?? "";
        if (name.startsWith("on") || name === "src" || name === "xlink:href" ||
            (name === "href" && (tag !== "a" || !/^https:\/\//i.test(value)))) node.removeAttribute(name);
      }
      if (tag === "a") {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
    }
    root.replaceChildren(template.content);
  }, [result.suggestions]);

  return <article className="discussion-turn">
    <p className="question-bubble">{question}</p>
    <div className="answer-card panel">
      <div className="panel-heading"><strong>Recherche web</strong>
        {result.inferenceSource && <span className="status-pill">Source réelle · {result.inferenceSource.toUpperCase()}</span>}
      </div>
      <DiscussionText text={result.text} renderInline={(line) => line.split(/(\[W\d+\])/g).map((part, index) => {
        const id = /^\[W(\d+)\]$/.exec(part)?.[1];
        const source = id && result.sources.find((item) => item.id === Number(id));
        return source ? <a key={index} href={source.url} target="_blank" rel="noopener noreferrer" title={source.title}>[{source.id}]</a> : part;
      })} />
      <h4>Sources web</h4>
      <ul>{result.sources.map((source) => <li key={source.id}>
        <a href={source.url} target="_blank" rel="noopener noreferrer">{source.title}</a>
      </li>)}</ul>
      <button type="button" onClick={() => {
        const sources = result.sources.map(({ id, title, url }) => `- [W${id}] ${title} — ${url}`);
        const markdown = ["# Recherche web", question, result.text, "## Sources web", sources.join("\n")].join("\n\n");
        downloadFile(new Blob([markdown], { type: "text/markdown;charset=utf-8" }), "recherche-web.md");
      }}>Exporter la recherche</button>
      {result.suggestions && <div ref={widget} aria-label="Suggestions Google Search" />}
    </div>
  </article>;
}
